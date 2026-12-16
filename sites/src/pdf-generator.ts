import PDFDocument from "pdfkit/js/pdfkit.standalone.js";
import { Buffer } from "buffer";
import type {
  Block,
  ExtractedArticle,
  InlineRun,
  ListItem,
  TableRow,
} from "./extractors/types";
import { coverageFromDoc, loadFonts, makeSanitizer, registerFonts, type FontSet } from "./fonts";
import {
  createImageLoader,
  sliceVertically,
  type ImageLoader,
  type PreparedImage,
} from "./image";

/** Page geometry (A4 in points; 1pt = 1/72 inch). */
const PAGE = { width: 595.28, height: 841.89 };
const MARGIN = 56; // ~0.78in
const FOOTER_HEIGHT = 28; // reserved strip at the bottom of every page
const CONTENT_WIDTH = PAGE.width - MARGIN * 2;

/** Type sizes, kept in one place so the document stays proportional. */
const TYPE = {
  title: 20,
  subtitle: 12.5,
  meta: 9.5,
  h1: 17,
  h2: 14,
  h3: 12,
  h4: 11,
  body: 11,
  quote: 11,
  list: 11,
  table: 9.5,
  code: 9,
  caption: 8.5,
  footer: 8,
} as const;

const COLOR = {
  ink: "#1a1a1a",
  heading: "#111111",
  muted: "#6b7280",
  faint: "#9ca3af",
  link: "#1d4ed8",
  quote: "#44403c",
  rule: "#e5e7eb",
  quoteBar: "#d6d3d1",
  codeBg: "#f4f4f5",
  noteBg: "#fffbeb",
  noteInk: "#92400e",
  noteBorder: "#fcd34d",
  tableHeadBg: "#f4f4f5",
  tableRule: "#e4e4e7",
} as const;

/**
 * Unicode superscript digits. Substack footnote references arrive as
 * `<sup>12</sup>`; rendering those as real superscript characters keeps
 * them on the baseline grid instead of forcing a font-size + baseline
 * hack inside pdfkit's continued-text chain (which cannot shift a
 * baseline mid-line without corrupting the line layout).
 */
const SUPERSCRIPT_DIGITS: Record<string, string> = {
  "0": "⁰",
  "1": "¹",
  "2": "²",
  "3": "³",
  "4": "⁴",
  "5": "⁵",
  "6": "⁶",
  "7": "⁷",
  "8": "⁸",
  "9": "⁹",
  "+": "⁺",
  "-": "⁻",
  "(": "⁽",
  ")": "⁾",
};

function toUnicodeSuperscript(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  let out = "";
  for (const ch of trimmed) {
    const mapped = SUPERSCRIPT_DIGITS[ch];
    if (!mapped) return null;
    out += mapped;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/*  Build context                                                      */
/* ------------------------------------------------------------------ */

type Doc = PDFKit.PDFDocument;

interface Ctx {
  doc: Doc;
  fonts: FontSet;
  /** Makes any string safe for the embedded font (see lib/fonts.ts). */
  clean: (s: string) => string;
  images: ImageLoader;
  article: ExtractedArticle;
  /** Current vertical cursor. */
  y: number;
  /** Lowest y a block may occupy before a page break is needed. */
  pageBottom: number;
  /** Outline (bookmark) parents, indexed by heading level. */
  outlineStack: Array<{ level: number; item: PDFKit.PDFOutline }>;
}

/** Start a new page and reset the cursor. */
function newPage(ctx: Ctx) {
  ctx.doc.addPage();
  ctx.y = MARGIN;
}

/** Ensure `needed` points of vertical space remain; page-break if not. */
function ensureSpace(ctx: Ctx, needed: number) {
  // Never break for something taller than a whole page — that block will
  // flow across pages on its own.
  const usable = ctx.pageBottom - MARGIN;
  if (needed >= usable) return;
  if (ctx.y + needed > ctx.pageBottom) newPage(ctx);
}

/** Font to use for a given bold/italic combination. */
function styledFont(fonts: FontSet, bold?: boolean, italic?: boolean): string {
  if (bold && italic) return fonts.boldItalic;
  if (bold) return fonts.bold;
  if (italic) return fonts.italic;
  return fonts.body;
}

/**
 * Resolve the font for an inline run relative to a block's base font.
 *
 * A `<strong>` inside a blockquote (whose base font is italic) has to
 * render bold-*italic*, not plain bold — so the base font's own style is
 * folded into the run's style rather than replaced by it.
 */
function runFont(ctx: Ctx, baseFont: string, run: InlineRun): string {
  const { fonts } = ctx;
  if (baseFont === fonts.mono || baseFont === fonts.monoBold) {
    return run.bold ? fonts.monoBold : fonts.mono;
  }
  const baseItalic = baseFont === fonts.italic || baseFont === fonts.boldItalic;
  const baseBold = baseFont === fonts.bold || baseFont === fonts.boldItalic;
  return styledFont(ctx.fonts, run.bold || baseBold, run.italic || baseItalic);
}

/* ------------------------------------------------------------------ */
/*  Inline runs                                                        */
/* ------------------------------------------------------------------ */

interface InlineOpts {
  width: number;
  baseFont: string;
  size: number;
  color: string;
  lineGap?: number;
  align?: "left" | "center" | "right" | "justify";
  /** Indent applied to wrapped lines only — used for list hanging indent. */
  hangingIndent?: number;
}

/** Prepare runs for drawing: sanitise text, fold superscripts, drop empties. */
function prepareRuns(ctx: Ctx, runs: InlineRun[]): InlineRun[] {
  const out: InlineRun[] = [];
  for (const run of runs) {
    let text = ctx.clean(run.text);
    if (!text) continue;
    let superscript = run.superscript;
    if (superscript) {
      const unicode = toUnicodeSuperscript(text);
      if (unicode) {
        text = unicode;
        superscript = false; // now rendered by the glyphs themselves
      }
    }
    out.push({ ...run, text, superscript });
  }
  return out;
}

/**
 * Measure how tall `runs` will be at `width`.
 *
 * This is only used to decide page breaks *before* drawing; the real
 * cursor position always comes from `doc.y` afterwards, so a small
 * error here costs a slightly early page break, never overlapping text.
 * (The previous version trusted the estimate as the cursor, which is
 * why mixed-weight paragraphs drifted and eventually collided.)
 */
function measureRuns(ctx: Ctx, runs: InlineRun[], opts: InlineOpts): number {
  const { doc } = ctx;
  const text = runs.map((r) => r.text).join("");
  if (!text) return 0;
  // Measure with the widest style present so the estimate errs high.
  const hasBold = runs.some((r) => r.bold);
  const font = hasBold ? runFont(ctx, opts.baseFont, { text: "", bold: true }) : opts.baseFont;
  doc.font(font).fontSize(opts.size);
  return doc.heightOfString(text, {
    width: opts.width,
    lineGap: opts.lineGap ?? 0,
  });
}

/**
 * Draw a sequence of inline runs starting at (x, y) and return the y
 * position immediately below the last line.
 *
 * pdfkit has no inline styling within one `.text()` call, so mixed
 * bold/italic/link text is drawn as a chain of `{ continued: true }`
 * calls with the font switched between them.
 *
 * The LAST fragment must be written with `continued: false`. Closing the
 * chain with a separate empty `text("")` instead leaves `doc.y` at the
 * top of the final line rather than below it — every block then started
 * one line too high and its first line collided with the previous
 * block's last line.
 */
function drawRuns(ctx: Ctx, runs: InlineRun[], x: number, y: number, opts: InlineOpts): number {
  const { doc } = ctx;
  const prepared = runs.filter((r) => r.text.length > 0);
  if (!prepared.length) return y;

  const lineGap = opts.lineGap ?? 0;

  prepared.forEach((run, index) => {
    const font = runFont(ctx, opts.baseFont, run);
    const size = run.superscript ? opts.size * 0.72 : opts.size;
    const color = run.link ? COLOR.link : opts.color;

    const textOpts: PDFKit.Mixins.TextOptions = {
      width: opts.width,
      align: opts.align ?? "left",
      lineGap,
      continued: index < prepared.length - 1,
      link: run.link && /^https?:\/\//i.test(run.link) ? run.link : undefined,
    };
    // pdfkit's `indent` shifts wrapped lines only, which is exactly the
    // hanging indent a list item needs. It must be set on the first
    // segment of the chain.
    if (index === 0 && opts.hangingIndent) {
      (textOpts as Record<string, unknown>).indent = opts.hangingIndent;
    }

    doc.font(font).fontSize(size).fillColor(color);
    if (index === 0) {
      doc.text(run.text, x, y, textOpts);
    } else {
      doc.text(run.text, textOpts);
    }
  });

  doc.font(opts.baseFont).fontSize(opts.size).fillColor(opts.color);
  return doc.y;
}

/** Draw plain text (no inline styling) and return the y below it. */
function drawText(
  ctx: Ctx,
  text: string,
  x: number,
  y: number,
  opts: InlineOpts,
): number {
  return drawRuns(ctx, [{ text }], x, y, opts);
}

/** Runs for a block: use structured runs when present, else the text. */
function blockRuns(ctx: Ctx, text: string, runs?: InlineRun[]): InlineRun[] {
  if (runs && runs.length) return prepareRuns(ctx, runs);
  const cleaned = ctx.clean(text);
  return cleaned ? [{ text: cleaned }] : [];
}

/* ------------------------------------------------------------------ */
/*  Block renderers                                                    */
/* ------------------------------------------------------------------ */

function writeHeading(ctx: Ctx, text: string, level: 1 | 2 | 3 | 4, runs?: InlineRun[]) {
  const prepared = blockRuns(ctx, text, runs);
  if (!prepared.length) return;

  const size = level === 1 ? TYPE.h1 : level === 2 ? TYPE.h2 : level === 3 ? TYPE.h3 : TYPE.h4;
  const spaceBefore = level === 1 ? 20 : level === 2 ? 16 : 12;
  const spaceAfter = level <= 2 ? 8 : 6;

  const opts: InlineOpts = {
    width: CONTENT_WIDTH,
    baseFont: ctx.fonts.bold,
    size,
    color: COLOR.heading,
    lineGap: 2,
  };
  const height = measureRuns(ctx, prepared, opts);

  // Orphan control: a heading must be followed by at least two lines of
  // text on the same page, otherwise it gets pushed to the next one.
  const orphanGuard = size * 2.4;
  ensureSpace(ctx, spaceBefore + height + spaceAfter + orphanGuard);

  ctx.y += spaceBefore;
  addOutlineItem(ctx, level, prepared.map((r) => r.text).join(""));
  ctx.y = drawRuns(ctx, prepared, MARGIN, ctx.y, opts) + spaceAfter;
}

/** Add a PDF bookmark so long articles are navigable in any viewer. */
function addOutlineItem(ctx: Ctx, level: number, title: string) {
  const label = title.trim().slice(0, 120);
  if (!label) return;
  try {
    while (
      ctx.outlineStack.length &&
      ctx.outlineStack[ctx.outlineStack.length - 1].level >= level
    ) {
      ctx.outlineStack.pop();
    }
    const parent = ctx.outlineStack.length
      ? ctx.outlineStack[ctx.outlineStack.length - 1].item
      : ctx.doc.outline;
    const item = parent.addItem(label, { expanded: false });
    ctx.outlineStack.push({ level, item });
  } catch {
    /* bookmarks are a nicety — never fail a document over one */
  }
}

function writeParagraph(ctx: Ctx, text: string, runs?: InlineRun[]) {
  const prepared = blockRuns(ctx, text, runs);
  if (!prepared.length) return;

  const opts: InlineOpts = {
    width: CONTENT_WIDTH,
    baseFont: ctx.fonts.body,
    size: TYPE.body,
    color: COLOR.ink,
    lineGap: 3.5,
  };
  // Keep at least two lines together at a page boundary.
  ensureSpace(ctx, Math.min(measureRuns(ctx, prepared, opts), TYPE.body * 2.8));
  ctx.y = drawRuns(ctx, prepared, MARGIN, ctx.y, opts) + 9;
}

function writeQuote(ctx: Ctx, text: string, runs?: InlineRun[]) {
  const prepared = blockRuns(ctx, text, runs);
  if (!prepared.length) return;

  const indent = 16;
  const opts: InlineOpts = {
    width: CONTENT_WIDTH - indent - 8,
    baseFont: ctx.fonts.italic,
    size: TYPE.quote,
    color: COLOR.quote,
    lineGap: 3.5,
  };

  ensureSpace(ctx, Math.min(measureRuns(ctx, prepared, opts) + 16, TYPE.quote * 3.5));
  ctx.y += 8;

  const startPage = pageIndex(ctx);
  const startY = ctx.y;
  const endY = drawRuns(ctx, prepared, MARGIN + indent, ctx.y, opts);

  // The accent bar is drawn after the text so its height matches what was
  // actually laid out. If the quote flowed onto another page, only bar
  // the final page's portion rather than drawing a bar of the wrong length.
  const barTop = pageIndex(ctx) === startPage ? startY : MARGIN;
  if (endY > barTop) {
    ctx.doc.save().rect(MARGIN, barTop, 2.5, endY - barTop).fill(COLOR.quoteBar).restore();
  }

  ctx.y = endY + 12;
}

/**
 * Render a (possibly nested) list.
 *
 * Level 0 uses •, level 1 ○, level 2 ▪, deeper levels –. Ordered lists
 * count 1. / a. / i. per level, restarting inside each parent. Wrapped
 * lines align under the item text rather than under the marker.
 *
 * The marker column is sized to the widest marker in each sibling group,
 * so a 249-entry reference list gets a column wide enough for "249."
 * instead of wrapping the number onto a second line.
 */
function writeList(ctx: Ctx, items: ListItem[], ordered: boolean, start = 1) {
  const INDENT = 18;

  ctx.y += 4;

  /** Width of the marker column for one group of sibling items. */
  const columnWidth = (
    listOrdered: boolean,
    depth: number,
    count: number,
    firstIndex: number,
  ): number => {
    ctx.doc.font(ctx.fonts.body).fontSize(TYPE.list);
    // Markers grow monotonically, so the first and last bound the group.
    const widest = Math.max(
      ctx.doc.widthOfString(markerFor(listOrdered, depth, firstIndex)),
      ctx.doc.widthOfString(markerFor(listOrdered, depth, firstIndex + count - 1)),
    );
    return Math.max(16, Math.min(widest + 8, 48));
  };

  const renderItem = (
    item: ListItem,
    depth: number,
    index: number,
    listOrdered: boolean,
    markerWidth: number,
  ) => {
    const left = MARGIN + depth * INDENT;
    const textWidth = CONTENT_WIDTH - depth * INDENT - markerWidth;
    const marker = ctx.clean(markerFor(listOrdered, depth, index));

    const prepared = blockRuns(ctx, item.text, item.runs);
    const opts: InlineOpts = {
      width: textWidth,
      baseFont: ctx.fonts.body,
      size: TYPE.list,
      color: COLOR.ink,
      lineGap: 2.5,
    };

    if (prepared.length) {
      ensureSpace(ctx, Math.min(measureRuns(ctx, prepared, opts), TYPE.list * 2.6));

      // The marker is placed by hand rather than with a width + align:
      // pdfkit still wraps inside a too-narrow box even with
      // `lineBreak: false`, which is what split "131." across two lines.
      ctx.doc.font(ctx.fonts.body).fontSize(TYPE.list).fillColor(COLOR.muted);
      const markerX = listOrdered
        ? left + markerWidth - 6 - ctx.doc.widthOfString(marker)
        : left;
      ctx.doc.text(marker, markerX, ctx.y, { lineBreak: false });

      // Draw the item text; the marker must not move the shared cursor.
      ctx.y = drawRuns(ctx, prepared, left + markerWidth, ctx.y, opts) + 4;
    }

    if (item.children?.length) {
      const childOrdered = item.childrenOrdered ?? false;
      const childWidth = columnWidth(childOrdered, depth + 1, item.children.length, 0);
      item.children.forEach((child, i) =>
        renderItem(child, depth + 1, i, childOrdered, childWidth),
      );
    }
  };

  const width = columnWidth(ordered, 0, items.length, start - 1);
  items.forEach((item, i) => renderItem(item, 0, i + start - 1, ordered, width));
  ctx.y += 6;
}

function markerFor(ordered: boolean, depth: number, index: number): string {
  if (ordered) {
    if (depth === 1) return `${String.fromCharCode(97 + (index % 26))}.`;
    if (depth === 2) return `${toRoman(index + 1)}.`;
    return `${index + 1}.`;
  }
  const glyphs = ["•", "○", "▪", "–", "·"];
  return glyphs[Math.min(depth, glyphs.length - 1)];
}

/** Lowercase Roman numerals (values up to 3999). */
function toRoman(num: number): string {
  const table: [number, string][] = [
    [1000, "m"], [900, "cm"], [500, "d"], [400, "cd"],
    [100, "c"], [90, "xc"], [50, "l"], [40, "xl"],
    [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"],
  ];
  let out = "";
  let n = num;
  for (const [value, numeral] of table) {
    while (n >= value) {
      out += numeral;
      n -= value;
    }
  }
  return out;
}

/**
 * Render a table with proportional column widths, a shaded header, and a
 * header row that repeats when the table spans a page break.
 */
function writeTable(ctx: Ctx, rows: TableRow[], caption?: string) {
  if (!rows.length) return;

  const { doc } = ctx;
  const padX = 6;
  const padY = 5;
  const minCol = 42;

  const colCount = rows.reduce((max, r) => Math.max(max, r.cells.length), 0);
  if (!colCount) return;

  // Natural width per column = its widest single line, capped so no one
  // column can swallow the table.
  const widths = new Array<number>(colCount).fill(minCol);
  doc.font(ctx.fonts.body).fontSize(TYPE.table);
  for (const row of rows) {
    for (let ci = 0; ci < colCount; ci++) {
      const cell = row.cells[ci];
      if (!cell) continue;
      doc.font(cell.header ? ctx.fonts.bold : ctx.fonts.body).fontSize(TYPE.table);
      const text = ctx.clean(cell.runs?.map((r) => r.text).join("") ?? cell.text);
      for (const line of text.split("\n")) {
        const w = doc.widthOfString(line) + padX * 2;
        if (w > widths[ci]) widths[ci] = w;
      }
    }
  }
  const maxCol = CONTENT_WIDTH * 0.55;
  for (let i = 0; i < colCount; i++) widths[i] = Math.min(widths[i], maxCol);

  // Scale to exactly the content width so the table is always flush.
  const total = widths.reduce((a, b) => a + b, 0);
  const scale = CONTENT_WIDTH / total;
  for (let i = 0; i < colCount; i++) widths[i] = widths[i] * scale;

  if (caption) {
    const capOpts: InlineOpts = {
      width: CONTENT_WIDTH,
      baseFont: ctx.fonts.italic,
      size: TYPE.caption,
      color: COLOR.muted,
      lineGap: 1,
    };
    ensureSpace(ctx, TYPE.caption * 2 + 40);
    ctx.y = drawText(ctx, caption, MARGIN, ctx.y, capOpts) + 4;
  }

  const headerRows = rows.filter((r) => r.cells.length && r.cells.every((c) => c.header));
  const headerRow = rows[0] && headerRows.includes(rows[0]) ? rows[0] : null;

  const drawRow = (row: TableRow): void => {
    // Row height = tallest cell.
    let height = 0;
    for (let ci = 0; ci < colCount; ci++) {
      const cell = row.cells[ci];
      const text = ctx.clean(cell?.runs?.map((r) => r.text).join("") ?? cell?.text ?? "");
      doc.font(cell?.header ? ctx.fonts.bold : ctx.fonts.body).fontSize(TYPE.table);
      const h = text
        ? doc.heightOfString(text, { width: widths[ci] - padX * 2, lineGap: 1.5 })
        : 0;
      if (h > height) height = h;
    }
    height += padY * 2;

    // `ctx.y > MARGIN` also guards the recursion below: on a fresh page a
    // row that is somehow taller than the page must be drawn anyway
    // rather than triggering an endless run of page breaks.
    if (ctx.y + height > ctx.pageBottom && ctx.y > MARGIN) {
      newPage(ctx);
      // Repeat the header so a split table stays readable.
      if (headerRow && row !== headerRow) drawRow(headerRow);
    }

    const isHeader = row.cells.length > 0 && row.cells.every((c) => c.header);
    if (isHeader) {
      doc.save().rect(MARGIN, ctx.y, CONTENT_WIDTH, height).fill(COLOR.tableHeadBg).restore();
    }

    let x = MARGIN;
    for (let ci = 0; ci < colCount; ci++) {
      const w = widths[ci];
      doc
        .save()
        .rect(x, ctx.y, w, height)
        .strokeColor(COLOR.tableRule)
        .lineWidth(0.5)
        .stroke()
        .restore();

      const cell = row.cells[ci];
      if (cell) {
        const runs = blockRuns(ctx, cell.text, cell.runs);
        if (runs.length) {
          drawRuns(ctx, runs, x + padX, ctx.y + padY, {
            width: w - padX * 2,
            baseFont: cell.header ? ctx.fonts.bold : ctx.fonts.body,
            size: TYPE.table,
            color: cell.header ? COLOR.heading : COLOR.ink,
            lineGap: 1.5,
          });
        }
      }
      x += w;
    }
    ctx.y += height;
  };

  ctx.y += 6;
  for (const row of rows) drawRow(row);
  ctx.y += 10;
}

/**
 * Render a code block.
 *
 * Lines are wrapped and paginated by hand: pdfkit's own wrapping would
 * happily run a long listing off the bottom of the page, and the shaded
 * panel has to be painted *before* the text of each page-segment so it
 * sits behind the code rather than over it.
 */
function writeCode(ctx: Ctx, text: string) {
  const { doc } = ctx;
  const cleaned = ctx.clean(text).replace(/\s+$/, "");
  if (!cleaned) return;

  const innerWidth = CONTENT_WIDTH - 20;
  doc.font(ctx.fonts.mono).fontSize(TYPE.code);
  const lineHeight = doc.currentLineHeight(true) + 1.5;

  // Wrap first so we know exactly how many rendered lines there will be.
  const lines: string[] = [];
  for (const raw of cleaned.split("\n")) {
    let current = raw.replace(/\t/g, "    ");
    if (!current) {
      lines.push("");
      continue;
    }
    while (doc.widthOfString(current) > innerWidth && current.length > 1) {
      let cut = current.length;
      while (cut > 1 && doc.widthOfString(current.slice(0, cut)) > innerWidth) cut--;
      const space = current.lastIndexOf(" ", cut);
      const at = space > cut * 0.5 ? space : cut;
      lines.push(current.slice(0, at));
      current = current.slice(at).replace(/^ +/, "");
    }
    lines.push(current);
  }

  ctx.y += 8;
  ensureSpace(ctx, lineHeight * 2 + 20);

  let index = 0;
  while (index < lines.length) {
    const room = Math.max(1, Math.floor((ctx.pageBottom - ctx.y - 12) / lineHeight));
    const take = Math.min(room, lines.length - index);
    const panelHeight = take * lineHeight + 12;

    doc
      .save()
      .roundedRect(MARGIN, ctx.y, CONTENT_WIDTH, panelHeight, 3)
      .fill(COLOR.codeBg)
      .restore();

    let lineY = ctx.y + 6;
    for (let i = 0; i < take; i++) {
      doc
        .font(ctx.fonts.mono)
        .fontSize(TYPE.code)
        .fillColor(COLOR.ink)
        .text(lines[index + i], MARGIN + 10, lineY, { width: innerWidth, lineBreak: false });
      lineY += lineHeight;
    }

    ctx.y += panelHeight;
    index += take;
    if (index < lines.length) newPage(ctx);
  }

  ctx.y += 10;
}

function writeNote(ctx: Ctx, text: string) {
  const cleaned = ctx.clean(text);
  if (!cleaned) return;

  const { doc } = ctx;
  const opts: InlineOpts = {
    width: CONTENT_WIDTH - 24,
    baseFont: ctx.fonts.italic,
    size: 9.5,
    color: COLOR.noteInk,
    lineGap: 2.5,
  };

  const height = measureRuns(ctx, [{ text: cleaned }], opts);
  ensureSpace(ctx, height + 24);
  ctx.y += 8;

  doc
    .save()
    .roundedRect(MARGIN, ctx.y, CONTENT_WIDTH, height + 16, 3)
    .fillAndStroke(COLOR.noteBg, COLOR.noteBorder)
    .restore();

  drawText(ctx, cleaned, MARGIN + 12, ctx.y + 8, opts);
  ctx.y += height + 16 + 10;
}

function writeDivider(ctx: Ctx) {
  ensureSpace(ctx, 24);
  ctx.y += 10;
  ctx.doc
    .save()
    .moveTo(MARGIN + CONTENT_WIDTH * 0.3, ctx.y)
    .lineTo(MARGIN + CONTENT_WIDTH * 0.7, ctx.y)
    .strokeColor(COLOR.rule)
    .lineWidth(1)
    .stroke()
    .restore();
  ctx.y += 12;
}

/** Tallness at which an image is treated as a figure to be given its own
 *  space rather than something that flows with the text. */
const TALL_IMAGE_RATIO = 1.4;

/** Never cut one image into more than this many pages. */
const MAX_IMAGE_SLICES = 10;

async function writeImage(
  ctx: Ctx,
  url: string,
  caption?: string,
  alt?: string,
  maxHeightRatio = 0.62,
  fallbackUrl?: string,
) {
  const image = (await ctx.images.get(url)) ?? (fallbackUrl ? await ctx.images.get(fallbackUrl) : null);
  if (!image) {
    // Don't clutter the article with a box for every decorative image
    // that failed; only say something when there is alt text worth
    // preserving.
    if (alt) writeNote(ctx, `[Image not available] ${alt}`);
    return;
  }

  const usableHeight = ctx.pageBottom - MARGIN;
  const ratio = image.height / image.width;

  // A tall infographic scaled to fit beside body text ends up a few
  // millimetres wide and unreadable. Give it the full column instead,
  // across as many pages as it needs.
  if (ratio > TALL_IMAGE_RATIO && CONTENT_WIDTH * ratio > usableHeight) {
    const rendered = await writeTallImage(ctx, image, caption);
    if (rendered) return;
  }

  const maxW = CONTENT_WIDTH;
  const maxH = usableHeight * (ratio > TALL_IMAGE_RATIO ? 0.9 : maxHeightRatio);

  let width = Math.min(maxW, image.width);
  let height = (width * image.height) / image.width;
  if (height > maxH) {
    width = (width * maxH) / height;
    height = maxH;
  }

  const captionOpts: InlineOpts = {
    width: CONTENT_WIDTH,
    baseFont: ctx.fonts.italic,
    size: TYPE.caption,
    color: COLOR.muted,
    lineGap: 1.5,
    align: "center",
  };
  const captionText = caption ? ctx.clean(caption) : "";
  const captionHeight = captionText
    ? measureRuns(ctx, [{ text: captionText }], captionOpts) + 6
    : 0;

  ensureSpace(ctx, height + captionHeight + 20);
  ctx.y += 8;

  try {
    ctx.doc.image(image.buffer, MARGIN + (CONTENT_WIDTH - width) / 2, ctx.y, {
      width,
      height,
    });
    ctx.y += height + 6;
  } catch {
    if (alt) writeNote(ctx, `[Image could not be embedded] ${alt}`);
    return;
  }

  if (captionText) {
    ctx.y = drawText(ctx, captionText, MARGIN, ctx.y, captionOpts) + 6;
  } else {
    ctx.y += 4;
  }
}

/**
 * Lay out a tall figure across full-width pages, slicing it into bands
 * when it is taller than a single page. Returns false if slicing wasn't
 * possible, so the caller can fall back to shrink-to-fit.
 */
async function writeTallImage(
  ctx: Ctx,
  image: PreparedImage,
  caption?: string,
): Promise<boolean> {
  const usableHeight = ctx.pageBottom - MARGIN;
  const fullHeight = (CONTENT_WIDTH * image.height) / image.width;
  const slices = Math.min(MAX_IMAGE_SLICES, Math.ceil(fullHeight / usableHeight));

  const bands = await sliceVertically(image, slices);
  if (!bands || bands.length < 2) return false;

  const captionText = caption ? ctx.clean(caption) : "";

  for (const band of bands) {
    const natural = (CONTENT_WIDTH * band.height) / band.width;
    // Only break the page when the band genuinely doesn't fit. Breaking
    // eagerly left pages holding a single orphaned word.
    if (ctx.pageBottom - ctx.y < natural * 0.92) newPage(ctx);

    const height = Math.min(natural, ctx.pageBottom - ctx.y);
    const width = (height * band.width) / band.height;
    try {
      ctx.doc.image(band.buffer, MARGIN + (CONTENT_WIDTH - width) / 2, ctx.y, { width, height });
      ctx.y += height + 6;
    } catch {
      /* skip this band rather than abandoning the figure */
    }
  }

  if (captionText) {
    ctx.y =
      drawText(ctx, captionText, MARGIN, ctx.y, {
        width: CONTENT_WIDTH,
        baseFont: ctx.fonts.italic,
        size: TYPE.caption,
        color: COLOR.muted,
        lineGap: 1.5,
        align: "center",
      }) + 6;
  }
  return true;
}

/* ------------------------------------------------------------------ */
/*  Document furniture                                                 */
/* ------------------------------------------------------------------ */

function writeHeader(ctx: Ctx, article: ExtractedArticle) {
  const sourceLabel = article.source === "manual" ? "ARTICLE" : article.source === "substack" ? "SUBSTACK" : "X (TWITTER)";

  ctx.y = drawText(ctx, sourceLabel, MARGIN, ctx.y, {
    width: CONTENT_WIDTH,
    baseFont: ctx.fonts.bold,
    size: 8,
    color: COLOR.faint,
  }) + 10;

  ctx.y = drawText(ctx, article.title, MARGIN, ctx.y, {
    width: CONTENT_WIDTH,
    baseFont: ctx.fonts.bold,
    size: TYPE.title,
    color: COLOR.heading,
    lineGap: 2,
  }) + 8;

  if (article.subtitle) {
    ctx.y = drawText(ctx, article.subtitle, MARGIN, ctx.y, {
      width: CONTENT_WIDTH,
      baseFont: ctx.fonts.italic,
      size: TYPE.subtitle,
      color: COLOR.muted,
      lineGap: 2,
    }) + 10;
  }

  const meta: string[] = [];
  if (article.author) {
    meta.push(
      article.authorHandle && article.authorHandle !== article.author
        ? `${article.author} (@${article.authorHandle})`
        : article.author,
    );
  }
  const date = formatDate(article.publishedAt);
  if (date) meta.push(date);
  if (article.readingMinutes) meta.push(`${article.readingMinutes} min read`);

  if (meta.length) {
    ctx.y = drawText(ctx, meta.join("  ·  "), MARGIN, ctx.y, {
      width: CONTENT_WIDTH,
      baseFont: ctx.fonts.body,
      size: TYPE.meta,
      color: COLOR.muted,
    }) + 4;
  }

  ctx.y = drawRuns(ctx, [{ text: ctx.clean(article.sourceUrl), link: article.sourceUrl }], MARGIN, ctx.y, {
    width: CONTENT_WIDTH,
    baseFont: ctx.fonts.body,
    size: 8,
    color: COLOR.faint,
  }) + 10;

  ctx.doc
    .save()
    .moveTo(MARGIN, ctx.y)
    .lineTo(MARGIN + CONTENT_WIDTH, ctx.y)
    .strokeColor(COLOR.rule)
    .lineWidth(1)
    .stroke()
    .restore();
  ctx.y += 16;
}

function formatDate(iso?: string): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
}

/**
 * Draw the footer on every buffered page.
 *
 * The bottom margin is temporarily zeroed: pdfkit auto-inserts a page
 * whenever text is written below the bottom margin, which would send
 * this loop into an endless page-adding spiral.
 */
function writeFooters(ctx: Ctx, article: ExtractedArticle) {
  const { doc } = ctx;
  const range = doc.bufferedPageRange();
  const label = ctx.clean(
    article.source === "manual" ? "Saved from pasted text" : article.source === "substack" ? "Saved from Substack" : "Saved from X",
  );

  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const savedBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;

    const y = PAGE.height - MARGIN + 12;
    doc.font(ctx.fonts.body).fontSize(TYPE.footer).fillColor(COLOR.faint);
    doc.text(label, MARGIN, y, { width: CONTENT_WIDTH / 2, align: "left", lineBreak: false });
    doc.text(`${i - range.start + 1} / ${range.count}`, MARGIN + CONTENT_WIDTH / 2, y, {
      width: CONTENT_WIDTH / 2,
      align: "right",
      lineBreak: false,
    });

    doc.page.margins.bottom = savedBottom;
  }
}

/** Index of the page currently being written to. */
function pageIndex(ctx: Ctx): number {
  const range = ctx.doc.bufferedPageRange();
  return range.start + range.count - 1;
}

/* ------------------------------------------------------------------ */
/*  Entry point                                                        */
/* ------------------------------------------------------------------ */

/** Render an `ExtractedArticle` to a PDF buffer. */
export async function generatePdf(article: ExtractedArticle): Promise<Buffer> {
  const doc = new PDFDocument({
    size: [PAGE.width, PAGE.height],
    margins: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN },
    bufferPages: true,
    autoFirstPage: true,
    info: {
      Title: article.title,
      Author: article.author || article.authorHandle || "",
      Subject: article.subtitle || article.title,
      Keywords: article.source,
      Creator: "Article → PDF",
      Producer: "pdfkit",
    },
  });

  // Fonts are registered per document — see lib/fonts.ts for why caching
  // this across documents is what produced the ENOENT 'Body-Bold' crash.
  const fonts = registerFonts(doc, await loadFonts());
  const clean = makeSanitizer(fonts.unicode ? coverageFromDoc(doc, fonts.body) : null);

  const ctx: Ctx = {
    doc,
    fonts,
    clean,
    images: createImageLoader(),
    article,
    y: MARGIN,
    pageBottom: PAGE.height - MARGIN - FOOTER_HEIGHT,
    outlineStack: [],
  };

  doc.font(fonts.body).fontSize(TYPE.body).fillColor(COLOR.ink);

  writeHeader(ctx, article);

  if (!fonts.unicode) {
    writeNote(
      ctx,
      "Unicode fonts could not be loaded, so Greek letters, " +
        "arrows and other special characters may be missing from this PDF.",
    );
  }
  if (article.warning) writeNote(ctx, article.warning);

  if (article.coverImageUrl) {
    await writeImage(ctx, article.coverImageUrl, undefined, undefined, 0.38);
  }

  for (const block of article.blocks) {
    await writeBlock(ctx, block);
  }

  writeFooters(ctx, article);
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    doc.end();
  });
}

async function writeBlock(ctx: Ctx, block: Block) {
  switch (block.type) {
    case "heading":
      writeHeading(ctx, block.text, block.level, block.runs);
      break;
    case "paragraph":
      writeParagraph(ctx, block.text, block.runs);
      break;
    case "quote":
      writeQuote(ctx, block.text, block.runs);
      break;
    case "list":
      writeList(ctx, block.items, block.ordered, block.start ?? 1);
      break;
    case "table":
      writeTable(ctx, block.rows, block.caption);
      break;
    case "code":
      writeCode(ctx, block.text);
      break;
    case "note":
      writeNote(ctx, block.text);
      break;
    case "divider":
      writeDivider(ctx);
      break;
    case "image":
      await writeImage(ctx, block.url, block.caption, block.alt, 0.62, block.fallbackUrl);
      break;
  }
}

/** Build a filesystem-safe filename for the download. */
export function buildFilename(article: ExtractedArticle): string {
  const base = (article.title || "article")
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 90)
    .replace(/^-+|-+$/g, "");
  return `${base || "article"}.pdf`;
}
