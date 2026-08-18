import PDFDocument from "pdfkit";
import path from "node:path";
import fs from "node:fs";
import type {
  Block,
  ExtractedArticle,
  InlineRun,
  ListItem,
} from "./extractors/types";

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/** Page geometry (A4 in points; 1pt = 1/72 inch). */
const PAGE = { width: 595.28, height: 841.89 };
const MARGIN = 56; // ~0.78in
const CONTENT_WIDTH = PAGE.width - MARGIN * 2;

/* ------------------------------------------------------------------ */
/*  Font registration                                                  */
/* ------------------------------------------------------------------ */

/**
 * IMPORTANT: pdfkit ships with 14 "Standard" PDF fonts (Helvetica,
 * Helvetica-Bold, Times, Courier, etc.) that use WinAnsiEncoding.
 * WinAnsiEncoding only covers Latin-1 + a handful of extras — it CANNOT
 * render Greek letters (α, β, γ), math arrows (→, ←), bullet glyphs
 * beyond U+2022 (○, ▪, ◦), em dashes, curly quotes, etc.
 *
 * Crucially, pdfkit checks the standard-font list BEFORE the registered
 * font registry when resolving a font by name. So calling
 *   doc.registerFont("Helvetica", "/path/to/LiberationSans.ttf")
 * does NOT override the built-in Helvetica — when you later call
 *   doc.font("Helvetica")
 * pdfkit still uses the built-in Standard font with WinAnsiEncoding.
 * (This is what caused the "weird E% thing" bug: α → `;`, ○ → `%Ë`,
 * ▪ → `%ª`, and the rest of the line cascading into garbage bytes.)
 *
 * The fix: register the TTFs under CUSTOM names that don't collide
 * with the Standard 14 (we use "Body", "Body-Bold", etc.) and update
 * every `doc.font(...)` call in this file to use those custom names.
 * pdfkit then resolves to the registered TTF, which embeds the full
 * Unicode cmap and supports every glyph the font ships with.
 *
 * Liberation Sans (shipped with the sandbox OS) is metrically equivalent
 * to Helvetica/Arial, so the existing layout math (line heights, char
 * widths) stays correct. It also ships with Greek, Cyrillic, math,
 * and geometric-shape glyphs, which covers everything we encounter in
 * Substack articles (chemical names like "5α-reductase", bullet sub-
 * levels like ○ and ▪, em dashes, curly quotes, etc.).
 *
 * If Liberation Sans isn't available, we silently fall back to the
 * built-in standard font for that name — Unicode glyphs will then
 * render as missing-glyph squares, but the document is still usable.
 */

/** Logical names for the fonts used throughout the PDF generator. */
export const FONT_NAMES = {
  body: "Body-Regular",
  bodyBold: "Body-Bold",
  bodyItalic: "Body-Italic",
  bodyBoldItalic: "Body-BoldItalic",
  mono: "Mono-Regular",
  monoBold: "Mono-Bold",
} as const;

let fontsRegistered = false;
function registerUnicodeFonts(doc: PDFDocument.PDFDocument) {
  if (fontsRegistered) return;
  fontsRegistered = true;
  const dirs = [
    "/usr/share/fonts/truetype/liberation",
    "/usr/share/fonts/truetype/dejavu",
  ];
  const resolve = (name: string): string | null => {
    for (const d of dirs) {
      const p = path.join(d, name);
      if (fs.existsSync(p)) return p;
    }
    return null;
  };
  const reg = (name: string, file: string) => {
    const p = resolve(file);
    if (!p) return false;
    try {
      doc.registerFont(name, p);
      return true;
    } catch {
      return false;
    }
  };

  // Body: Liberation Sans (custom names — NOT "Helvetica" — so pdfkit
  // actually picks up the registered TTF and uses its Unicode cmap).
  reg(FONT_NAMES.body, "LiberationSans-Regular.ttf");
  reg(FONT_NAMES.bodyBold, "LiberationSans-Bold.ttf");
  reg(FONT_NAMES.bodyItalic, "LiberationSans-Italic.ttf");
  reg(FONT_NAMES.bodyBoldItalic, "LiberationSans-BoldItalic.ttf");
  // Mono: Liberation Mono for code blocks (Unicode-capable too).
  reg(FONT_NAMES.mono, "LiberationMono-Regular.ttf");
  reg(FONT_NAMES.monoBold, "LiberationMono-Bold.ttf");
}

/**
 * Pick the body font for a given styling combination. Returns one of
 * the FONT_NAMES.body* constants. Used everywhere a paragraph, list,
 * heading, or quote needs to switch fonts based on bold/italic runs.
 */
function bodyFontFor(opts: { bold?: boolean; italic?: boolean }): string {
  if (opts.bold && opts.italic) return FONT_NAMES.bodyBoldItalic;
  if (opts.bold) return FONT_NAMES.bodyBold;
  if (opts.italic) return FONT_NAMES.bodyItalic;
  return FONT_NAMES.body;
}

/**
 * Resolve a variant of the given base font for an inline run's styling.
 *
 * Why we need this: blocks like `quote` use an italic base font, but an
 * inline `<strong>` inside that quote should render as **bold-italic**,
 * not plain bold. The previous implementation special-cased the
 * "Helvetica-*" family names directly; this version works for any base
 * font in our FONT_NAMES registry by recognizing which family the base
 * font belongs to and returning the matching styled variant.
 *
 *   baseFontFamilyFor(FONT_NAMES.body,        bold, italic) -> Body-Bold / Body-Italic / Body-BoldItalic
 *   baseFontFamilyFor(FONT_NAMES.bodyItalic,  bold, italic) -> Body-BoldItalic / Body-Italic / Body-BoldItalic
 *   baseFontFamilyFor(FONT_NAMES.bodyBold,    bold, italic) -> Body-Bold / Body-BoldItalic / Body-BoldItalic
 *
 * For fonts outside the body family (e.g. mono), the base font is
 * returned unchanged — bold/italic mono variants aren't currently
 * used in this codebase.
 */
function baseFontFamilyFor(
  baseFont: string,
  bold: boolean | undefined,
  italic: boolean | undefined,
): string {
  const isBody = (
    [
      FONT_NAMES.body,
      FONT_NAMES.bodyBold,
      FONT_NAMES.bodyItalic,
      FONT_NAMES.bodyBoldItalic,
    ] as string[]
  ).includes(baseFont);
  if (!isBody) return baseFont;
  return bodyFontFor({ bold, italic });
}

/**
 * Fetch an image as a Buffer. Returns null on any failure so the PDF
 * generator can skip the image instead of crashing the whole document.
 *
 * We set a generous timeout and follow redirects — Substack images live
 * behind a `substackcdn.com/image/fetch/...` proxy that may itself redirect
 * to S3 / Fastly.
 */
async function fetchImageBuffer(
  url: string,
  timeoutMs = 20000,
): Promise<{ buffer: Buffer; contentType: string } | null> {
  try {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), timeoutMs);
    const res = await fetch(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "image/*,*/*;q=0.8" },
      redirect: "follow",
      signal: controller.signal,
    });
    clearTimeout(t);
    if (!res.ok) return null;
    const contentType = res.headers.get("content-type") || "image/jpeg";
    // Reject SVGs — pdfkit can't embed them without conversion.
    if (contentType.includes("svg")) return null;
    const arrayBuffer = await res.arrayBuffer();
    return { buffer: Buffer.from(arrayBuffer), contentType };
  } catch {
    return null;
  }
}

/** Strip query string from a URL when matching file extensions. */
function looksLikeSvg(url: string): boolean {
  const path = url.split("?")[0].toLowerCase();
  return path.endsWith(".svg");
}

interface PdfBuildContext {
  doc: PDFDocument.PDFDocument;
  article: ExtractedArticle;
  /** Current Y cursor on the page. */
  y: number;
  /** Total page height for page-break math. */
  pageBottom: number;
}

/**
 * Ensure there's at least `needed` points of vertical space left on the
 * current page; if not, add a new page and reset `y` to the top margin.
 */
function ensureSpace(ctx: PdfBuildContext, needed: number) {
  if (ctx.y + needed > ctx.pageBottom) {
    ctx.doc.addPage();
    ctx.y = MARGIN;
  }
}

function writeHeading(
  ctx: PdfBuildContext,
  text: string,
  level: 1 | 2 | 3 | 4,
  runs?: InlineRun[],
) {
  const sizes: Record<number, number> = { 1: 18, 2: 14, 3: 12, 4: 11 };
  const size = sizes[level];
  const spaceBefore = level === 1 ? 18 : level === 2 ? 14 : 10;
  const spaceAfter = 6;

  // Measure heading height
  const measureFont = FONT_NAMES.bodyBold;
  const height = runs
    ? measureRunsHeight(ctx, runs, {
        width: CONTENT_WIDTH,
        font: measureFont,
        size,
        lineGap: 2,
        superscriptScale: 0.7,
      })
    : ctx.doc.heightOfString(text, {
        width: CONTENT_WIDTH,
        font: measureFont,
        size,
        lineGap: 2,
      });

  ensureSpace(ctx, spaceBefore + height + spaceAfter);
  ctx.y += spaceBefore;
  ctx.doc.font(measureFont).fontSize(size).fillColor("#111111");

  if (runs && runs.length) {
    renderRuns(ctx, runs, MARGIN, ctx.y, {
      width: CONTENT_WIDTH,
      align: "left",
      lineGap: 2,
      baseFont: measureFont,
      baseSize: size,
      baseColor: "#111111",
      superscriptScale: 0.7,
    });
  } else {
    ctx.doc.text(text, MARGIN, ctx.y, {
      width: CONTENT_WIDTH,
      align: "left",
      lineGap: 2,
    });
  }
  ctx.y += height + spaceAfter;
  ctx.doc.font(FONT_NAMES.body).fillColor("#222222");
}

function writeParagraph(ctx: PdfBuildContext, text: string, runs?: InlineRun[]) {
  const size = 11;
  const lineGap = 4;
  const baseFont = FONT_NAMES.body;
  const height = runs
    ? measureRunsHeight(ctx, runs, {
        width: CONTENT_WIDTH,
        font: baseFont,
        size,
        lineGap,
        superscriptScale: 0.65,
      })
    : ctx.doc.heightOfString(text, {
        width: CONTENT_WIDTH,
        font: baseFont,
        size,
        lineGap,
      });
  ensureSpace(ctx, height + 8);
  ctx.y += 4;
  ctx.doc.font(baseFont).fontSize(size).fillColor("#222222");
  if (runs && runs.length) {
    renderRuns(ctx, runs, MARGIN, ctx.y, {
      width: CONTENT_WIDTH,
      align: "left",
      lineGap,
      baseFont,
      baseSize: size,
      baseColor: "#222222",
      superscriptScale: 0.65,
    });
  } else {
    ctx.doc.text(text, MARGIN, ctx.y, {
      width: CONTENT_WIDTH,
      align: "left",
      lineGap,
    });
  }
  ctx.y += height + 4;
}

function writeQuote(ctx: PdfBuildContext, text: string, runs?: InlineRun[]) {
  const size = 11;
  const lineGap = 4;
  const baseFont = FONT_NAMES.bodyItalic;
  const quoteWidth = CONTENT_WIDTH - 24;
  const height = runs
    ? measureRunsHeight(ctx, runs, {
        width: quoteWidth,
        font: baseFont,
        size,
        lineGap,
        superscriptScale: 0.65,
      })
    : ctx.doc.heightOfString(text, {
        width: quoteWidth,
        font: baseFont,
        size,
        lineGap,
      });
  ensureSpace(ctx, height + 16);
  ctx.y += 8;
  // Left border bar
  ctx.doc
    .rect(MARGIN, ctx.y, 3, height)
    .fill("#888888")
    .fillColor("#555555");
  ctx.doc.font(baseFont).fontSize(size);
  if (runs && runs.length) {
    renderRuns(ctx, runs, MARGIN + 12, ctx.y, {
      width: quoteWidth,
      align: "left",
      lineGap,
      baseFont,
      baseSize: size,
      baseColor: "#555555",
      superscriptScale: 0.65,
    });
  } else {
    ctx.doc.text(text, MARGIN + 12, ctx.y, {
      width: quoteWidth,
      align: "left",
      lineGap,
    });
  }
  ctx.y += height + 12;
  ctx.doc.font(FONT_NAMES.body).fillColor("#222222");
}

/**
 * Render a list with proper support for nested sub-bullets.
 *
 * Each item gets its own line at the current nesting level. Sub-items
 * are rendered with increasing left indentation (INDENT_PER_LEVEL per
 * level) and a different bullet glyph per depth:
 *
 *   Level 0 (•):   • Top-level item
 *   Level 1 (○):      ○ Sub-item
 *   Level 2 (▪):        ▪ Sub-sub-item
 *   Level 3 (–):          – Deeper item
 *
 * For ordered lists, the glyph is "N." at level 0, "a.", "b." at level 1
 * (restarting per parent), "i.", "ii." at level 2, and "•" beyond.
 *
 * Long items wrap correctly with hanging indentation — the bullet glyph
 * is drawn at the item's left edge and the text is placed at
 * `bulletWidth` offset. Wrapped lines align under the text, not under
 * the bullet, which is the standard typographic convention.
 */
function writeList(
  ctx: PdfBuildContext,
  items: ListItem[],
  ordered: boolean,
) {
  const size = 11;
  const lineGap = 3;
  const INDENT_PER_LEVEL = 16; // pts of left indentation per nesting level
  const BULLET_WIDTH = 18; // pts of space reserved for the bullet glyph
  const baseFont = FONT_NAMES.body;
  const baseColor = "#222222";
  ctx.doc.fontSize(size).font(baseFont).fillColor(baseColor);
  ctx.y += 4;

  /**
   * Render a single list item with the given depth. Recursively renders
   * the item's children at depth + 1.
   */
  const renderItem = (item: ListItem, depth: number, index: number) => {
    const leftPad = MARGIN + depth * INDENT_PER_LEVEL;
    const maxWidth = CONTENT_WIDTH - depth * INDENT_PER_LEVEL;
    const bullet = getBulletGlyph(ordered, depth, index);

    // Measure the item's text height (including wrapped lines).
    const textWidth = maxWidth - BULLET_WIDTH;
    const itemRuns = item.runs && item.runs.length ? item.runs : [{ text: item.text }];
    const itemHeight = measureRunsHeight(ctx, itemRuns, {
      width: textWidth,
      font: baseFont,
      size,
      lineGap,
      superscriptScale: 0.65,
    });

    // If the item would overflow the page, start a new page.
    ensureSpace(ctx, itemHeight + 4);

    // Draw the bullet glyph (or number) at the left edge.
    ctx.doc
      .font(FONT_NAMES.bodyBold)
      .fontSize(size)
      .fillColor(baseColor)
      .text(bullet, leftPad, ctx.y, {
        width: BULLET_WIDTH,
        align: "left",
      });

    // Draw the item's text at the bullet offset, with hanging indent
    // so wrapped lines align under the text (not under the bullet).
    ctx.doc.font(baseFont).fontSize(size).fillColor(baseColor);
    renderRuns(ctx, itemRuns, leftPad + BULLET_WIDTH, ctx.y, {
      width: textWidth,
      align: "left",
      lineGap,
      baseFont,
      baseSize: size,
      baseColor,
      superscriptScale: 0.65,
      // Hanging indent: lines after the first align under the start of text
      hangingIndent: BULLET_WIDTH,
    });

    ctx.y += itemHeight + 3;

    // Render children at depth + 1.
    if (item.children && item.children.length) {
      for (let i = 0; i < item.children.length; i++) {
        renderItem(item.children[i], depth + 1, i);
      }
    }
  };

  for (let i = 0; i < items.length; i++) {
    renderItem(items[i], 0, i);
  }
  ctx.y += 4;
}

/**
 * Bullet glyph for a given nesting depth and index. Uses different
 * glyphs per level for unordered lists and numeric/alpha/roman for
 * ordered lists.
 */
function getBulletGlyph(ordered: boolean, depth: number, index: number): string {
  if (ordered) {
    if (depth === 0) return `${index + 1}.`;
    if (depth === 1) return `${String.fromCharCode(97 + (index % 26))}.`; // a., b., c., ...
    if (depth === 2) return `${toRoman(index + 1)}.`; // i., ii., iii., ...
    return `${index + 1}.`;
  }
  // Unordered: cycle through glyphs per level
  const glyphs = ["•", "○", "▪", "–", "·"];
  return glyphs[Math.min(depth, glyphs.length - 1)];
}

/** Convert an integer to lowercase Roman numerals (max ~3999). */
function toRoman(num: number): string {
  const vals: [number, string][] = [
    [1000, "m"], [900, "cm"], [500, "d"], [400, "cd"],
    [100, "c"], [90, "xc"], [50, "l"], [40, "xl"],
    [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"],
  ];
  let out = "";
  for (const [v, s] of vals) {
    while (num >= v) {
      out += s;
      num -= v;
    }
  }
  return out;
}

/**
 * Render a table. We compute column widths proportional to the longest
 * cell text in each column (capped so the table fits inside the content
 * width). Header cells render bold with a light gray background; body
 * cells render normally. Each row's height is the tallest cell.
 */
function writeTable(
  ctx: PdfBuildContext,
  rows: { cells: { text: string; runs?: InlineRun[]; header?: boolean }[] }[],
  caption?: string,
) {
  const size = 9.5;
  const lineGap = 2;
  const cellPaddingX = 6;
  const cellPaddingY = 4;
  const minColWidth = 40;
  const maxColWidth = CONTENT_WIDTH * 0.5;

  if (!rows.length) return;

  // Determine column count from the widest row.
  const colCount = rows.reduce((m, r) => Math.max(m, r.cells.length), 0);
  if (!colCount) return;

  // Measure each column's "natural" width = longest cell text width.
  const colWidths: number[] = new Array(colCount).fill(minColWidth);
  ctx.doc.fontSize(size).font(FONT_NAMES.body);
  for (const row of rows) {
    row.cells.forEach((cell, ci) => {
      if (ci >= colCount) return;
      const text = cell.runs ? cell.runs.map((r) => r.text).join("") : cell.text;
      const lines = text.split("\n");
      for (const line of lines) {
        const w = ctx.doc.widthOfString(line, { font: FONT_NAMES.body, size });
        if (w > colWidths[ci]) colWidths[ci] = w;
      }
    });
  }
  // Cap each column to maxColWidth and add padding.
  for (let i = 0; i < colWidths.length; i++) {
    colWidths[i] = Math.min(colWidths[i] + cellPaddingX * 2, maxColWidth);
  }
  // Scale columns to fit within CONTENT_WIDTH proportionally.
  const totalWidth = colWidths.reduce((a, b) => a + b, 0);
  if (totalWidth > CONTENT_WIDTH) {
    const scale = CONTENT_WIDTH / totalWidth;
    for (let i = 0; i < colWidths.length; i++) {
      colWidths[i] = Math.max(minColWidth, colWidths[i] * scale);
    }
  }

  // Optional caption above the table
  if (caption) {
    const capH = ctx.doc
      .font(FONT_NAMES.bodyItalic)
      .fontSize(9)
      .heightOfString(caption, { width: CONTENT_WIDTH, font: FONT_NAMES.bodyItalic, size: 9 });
    ensureSpace(ctx, capH + 6);
    ctx.doc
      .font(FONT_NAMES.bodyItalic)
      .fontSize(9)
      .fillColor("#666666")
      .text(caption, MARGIN, ctx.y, { width: CONTENT_WIDTH, align: "left" });
    ctx.y += capH + 4;
  }

  // Draw each row.
  for (const row of rows) {
    // Compute row height = max cell height
    let rowHeight = 0;
    for (let ci = 0; ci < colCount; ci++) {
      const cell = row.cells[ci] || { text: "" };
      const cellWidth = colWidths[ci] - cellPaddingX * 2;
      const text = cell.runs ? cell.runs.map((r) => r.text).join("") : cell.text;
      const h = ctx.doc.heightOfString(text, {
        width: cellWidth,
        font: cell.header ? FONT_NAMES.bodyBold : FONT_NAMES.body,
        size,
        lineGap,
      });
      if (h > rowHeight) rowHeight = h;
    }
    rowHeight += cellPaddingY * 2;

    ensureSpace(ctx, rowHeight + 1);

    // Header row: draw light gray background.
    const isHeaderRow = row.cells.every((c) => c.header);
    if (isHeaderRow) {
      ctx.doc
        .rect(MARGIN, ctx.y, colWidths.reduce((a, b) => a + b, 0), rowHeight)
        .fill("#f3f4f6")
        .fillColor("#1f2937");
    }

    // Draw cell borders (light gray lines)
    let xCursor = MARGIN;
    for (let ci = 0; ci < colCount; ci++) {
      const w = colWidths[ci];
      ctx.doc
        .rect(xCursor, ctx.y, w, rowHeight)
        .strokeColor("#d1d5db")
        .lineWidth(0.4)
        .stroke();
      const cell = row.cells[ci] || { text: "" };
      const cellFont = cell.header ? FONT_NAMES.bodyBold : FONT_NAMES.body;
      const text = cell.runs ? cell.runs.map((r) => r.text).join("") : cell.text;
      ctx.doc
        .font(cellFont)
        .fontSize(size)
        .fillColor(cell.header ? "#111111" : "#1f2937")
        .text(text, xCursor + cellPaddingX, ctx.y + cellPaddingY, {
          width: w - cellPaddingX * 2,
          align: "left",
          lineGap,
        });
      xCursor += w;
    }
    ctx.y += rowHeight;
  }
  ctx.y += 6;
  ctx.doc.font(FONT_NAMES.body).fillColor("#222222");
}

/* ------------------------------------------------------------------ */
/*  Inline run rendering with mixed styling                            */
/* ------------------------------------------------------------------ */

/**
 * Render a sequence of inline runs at (x, y) with mixed bold/italic/
 * superscript styling and optional clickable links.
 *
 * pdfkit doesn't support inline styling in a single `.text()` call. The
 * workaround is to use `{ continued: true }` and switch fonts between
 * consecutive text runs. After the last run, we issue a final
 * `.text("", x, y, { width, ... })` to reset the cursor.
 *
 * For superscript runs, we reduce the font size by `superscriptScale`
 * (e.g., 0.65) and offset the baseline upward by ~30% of the base size.
 *
 * The `hangingIndent` option, when set, indents wrapped lines (lines
 * after the first) by that many points. Used for list items so wrapped
 * text aligns under the start of the item rather than under the bullet.
 */
function renderRuns(
  ctx: PdfBuildContext,
  runs: InlineRun[],
  x: number,
  y: number,
  opts: {
    width: number;
    align?: "left" | "center" | "right";
    lineGap?: number;
    baseFont: string;
    baseSize: number;
    baseColor: string;
    superscriptScale: number;
    hangingIndent?: number;
  },
) {
  const {
    width,
    align = "left",
    lineGap = 0,
    baseFont,
    baseSize,
    baseColor,
    superscriptScale,
    hangingIndent = 0,
  } = opts;

  // pdfkit uses `continued: true` to chain text runs with mixed styling.
  // The first call positions the text; subsequent calls append inline.
  // We split each run on newlines so that "\n" inside a run starts a
  // new line (pdfkit treats "\n" as a line break in continued mode too).
  let isFirst = true;
  for (const run of runs) {
    if (!run.text) continue;
    // Build the font name for this run, derived from the base font
    // (so quote blocks correctly render their bold variants in italic).
    const font = baseFontFamilyFor(baseFont, run.bold, run.italic);
    const size = run.superscript ? baseSize * superscriptScale : baseSize;
    const yOffset = run.superscript ? -baseSize * 0.3 : 0;
    const color = baseColor;

    // If the run is a link, render in blue.
    const linkColor = run.link ? "#2563eb" : color;

    // pdfkit needs us to position the FIRST run; subsequent runs continue
    // from the previous. Newlines within a run will be respected.
    const textOpts: PDFDocument.PDFOptions = {
      width,
      align,
      lineGap,
      continued: true,
      link: run.link || undefined,
    };
    // For hanging indent, we set indent (subsequent lines) only on the
    // first run — but pdfkit doesn't have a hanging-indent option per se.
    // We achieve hanging indent via `indent` on the text options, which
    // shifts wrapped lines. (NOTE: pdfkit's `indent` only applies to
    // wrapped lines, NOT to the first line — exactly what we want for
    // a hanging indent.)
    if (isFirst && hangingIndent > 0) {
      (textOpts as Record<string, unknown>).indent = hangingIndent;
    }

    if (isFirst) {
      ctx.doc
        .font(font)
        .fontSize(size)
        .fillColor(linkColor)
        .text(run.text, x, y + yOffset, textOpts);
      isFirst = false;
    } else {
      ctx.doc
        .font(font)
        .fontSize(size)
        .fillColor(linkColor)
        .text(run.text, textOpts);
    }
  }
  // Final call to close out the continued chain
  ctx.doc
    .font(baseFont)
    .fontSize(baseSize)
    .fillColor(baseColor)
    .text("", { continued: false });
}

/**
 * Measure the height of a sequence of inline runs. Used to compute
 * page-break math before we render.
 *
 * The simplest reliable approximation is to concatenate the run texts
 * (applying superscript shrink only affects width, not line count) and
 * ask pdfkit for the height. Superscripts are shorter than the line
 * height so the approximation slightly overestimates — which is safe
 * for page-break purposes.
 */
function measureRunsHeight(
  ctx: PdfBuildContext,
  runs: InlineRun[],
  opts: {
    width: number;
    font: string;
    size: number;
    lineGap?: number;
    superscriptScale: number;
  },
): number {
  const { width, font, size, lineGap = 0, superscriptScale } = opts;
  const fullText = runs.map((r) => r.text).join("");
  // Approximate height: use pdfkit's heightOfString on the full text.
  // This won't account for the smaller superscript font, but the
  // approximation is conservative (slight overestimate).
  return ctx.doc.heightOfString(fullText, {
    width,
    font,
    size,
    lineGap,
  });
}

function writeCode(ctx: PdfBuildContext, text: string) {
  const size = 9.5;
  const lineGap = 2;
  ctx.doc.fontSize(size).font(FONT_NAMES.mono).fillColor("#1f2937");
  const height = ctx.doc.heightOfString(text, {
    width: CONTENT_WIDTH - 16,
    font: FONT_NAMES.mono,
    size,
    lineGap,
  });
  ensureSpace(ctx, height + 12);
  ctx.y += 6;
  ctx.doc
    .rect(MARGIN, ctx.y, CONTENT_WIDTH, height + 8)
    .fill("#f3f4f6")
    .fillColor("#1f2937");
  ctx.doc.text(text, MARGIN + 8, ctx.y + 4, {
    width: CONTENT_WIDTH - 16,
    align: "left",
    lineGap,
  });
  ctx.y += height + 12;
  ctx.doc.font(FONT_NAMES.body).fillColor("#222222");
}

function writeNote(ctx: PdfBuildContext, text: string) {
  const size = 10;
  const lineGap = 3;
  ctx.doc.fontSize(size).font(FONT_NAMES.bodyItalic).fillColor("#7c5b00");
  const height = ctx.doc.heightOfString(text, {
    width: CONTENT_WIDTH - 16,
    font: FONT_NAMES.bodyItalic,
    size,
    lineGap,
  });
  ensureSpace(ctx, height + 12);
  ctx.y += 6;
  ctx.doc
    .rect(MARGIN, ctx.y, CONTENT_WIDTH, height + 8)
    .fill("#fff7e0")
    .fillColor("#7c5b00");
  ctx.doc.text(text, MARGIN + 8, ctx.y + 4, {
    width: CONTENT_WIDTH - 16,
    align: "left",
    lineGap,
  });
  ctx.y += height + 12;
  ctx.doc.font(FONT_NAMES.body).fillColor("#222222");
}

function writeDivider(ctx: PdfBuildContext) {
  ensureSpace(ctx, 16);
  ctx.y += 8;
  ctx.doc
    .moveTo(MARGIN, ctx.y)
    .lineTo(MARGIN + CONTENT_WIDTH, ctx.y)
    .strokeColor("#cccccc")
    .lineWidth(0.5)
    .stroke();
  ctx.y += 8;
}

async function writeImage(
  ctx: PdfBuildContext,
  url: string,
  caption?: string,
  alt?: string,
) {
  if (looksLikeSvg(url)) {
    writeNote(ctx, `[Image skipped — SVG not supported] ${alt || ""}`.trim());
    return;
  }

  const fetched = await fetchImageBuffer(url);
  if (!fetched) {
    writeNote(
      ctx,
      `[Image could not be loaded]\nSource: ${url}${alt ? `\nAlt: ${alt}` : ""}`,
    );
    return;
  }

  // Determine display width / height while preserving aspect ratio.
  // pdfkit will read intrinsic dimensions from the buffer.
  let intrinsicW = 0;
  let intrinsicH = 0;
  try {
    // pdfkit exposes image metadata via the embedded image object after
    // `doc.image(...)` — but we want to know dimensions BEFORE placing.
    // Use the buffer's first bytes for PNG/JPEG headers as a fallback.
    const b = fetched.buffer;
    if (
      b.length >= 24 &&
      b[0] === 0xff &&
      b[1] === 0xd8 &&
      b[2] === 0xff
    ) {
      // JPEG — scan for SOFx marker (0xFFC0-0xFFCF, except 0xFFC4/0xFFC8/0xFFCC)
      let i = 2;
      while (i < b.length - 9) {
        if (b[i] !== 0xff) {
          i++;
          continue;
        }
        const marker = b[i + 1];
        if (
          marker >= 0xc0 &&
          marker <= 0xcf &&
          marker !== 0xc4 &&
          marker !== 0xc8 &&
          marker !== 0xcc
        ) {
          intrinsicH = b.readUInt16BE(i + 5);
          intrinsicW = b.readUInt16BE(i + 7);
          break;
        }
        const segLen = b.readUInt16BE(i + 2);
        i += 2 + segLen;
      }
    } else if (
      b.length >= 24 &&
      b[0] === 0x89 &&
      b[1] === 0x50 &&
      b[2] === 0x4e &&
      b[3] === 0x47
    ) {
      intrinsicW = b.readUInt32BE(16);
      intrinsicH = b.readUInt32BE(20);
    } else if (
      b.length >= 12 &&
      b[0] === 0x52 &&
      b[1] === 0x49 &&
      b[2] === 0x46 &&
      b[3] === 0x46 &&
      b[8] === 0x57 &&
      b[9] === 0x45 &&
      b[10] === 0x42 &&
      b[11] === 0x50
    ) {
      // WebP — too complex to parse headers quickly; fall through to
      // pdfkit's intrinsic detection. pdfkit supports WebP via dep.
    }
  } catch {
    /* ignore — let pdfkit handle */
  }

  // Cap width to content area; scale height proportionally.
  const maxW = CONTENT_WIDTH;
  const maxH = PAGE.height * 0.65; // never let a single image dominate a page

  let displayW = Math.min(maxW, intrinsicW || maxW);
  let displayH = intrinsicW && intrinsicH
    ? (displayW * intrinsicH) / intrinsicW
    : displayW * 0.6;

  if (displayH > maxH) {
    const ratio = maxH / displayH;
    displayH = maxH;
    displayW = displayW * ratio;
  }

  // Reserve vertical space; if not enough, add a new page.
  const captionHeight = caption
    ? ctx.doc
        .font(FONT_NAMES.bodyItalic)
        .fontSize(9)
        .heightOfString(caption, { width: CONTENT_WIDTH }) + 6
    : 0;
  ensureSpace(ctx, displayH + captionHeight + 12);

  ctx.y += 8;
  try {
    ctx.doc.image(fetched.buffer, MARGIN, ctx.y, {
      width: displayW,
      // pdfkit auto-calculates height when only width is given
    });
    ctx.y += displayH + 4;
  } catch (err) {
    writeNote(
      ctx,
      `[Image could not be embedded: ${(err as Error).message}]\nSource: ${url}`,
    );
    return;
  }

  if (caption) {
    ctx.doc
      .font(FONT_NAMES.bodyItalic)
      .fontSize(9)
      .fillColor("#666666")
      .text(caption, MARGIN, ctx.y, {
        width: CONTENT_WIDTH,
        align: "center",
      });
    const capH = ctx.doc.heightOfString(caption, {
      width: CONTENT_WIDTH,
      font: FONT_NAMES.bodyItalic,
      size: 9,
    });
    ctx.y += capH + 4;
    ctx.doc.font(FONT_NAMES.body).fillColor("#222222");
  }
}

function writeHeader(ctx: PdfBuildContext, article: ExtractedArticle) {
  const { doc } = ctx;

  // Source badge — small uppercase tag at the very top
  const sourceLabel =
    article.source === "x" ? "X (Twitter)" : article.source === "twitter" ? "X (Twitter)" : "Substack";
  doc
    .font(FONT_NAMES.bodyBold)
    .fontSize(9)
    .fillColor("#9ca3af")
    .text(sourceLabel.toUpperCase(), MARGIN, ctx.y, {
      width: CONTENT_WIDTH,
      align: "left",
    });
  ctx.y += 14;

  // Title
  doc
    .font(FONT_NAMES.bodyBold)
    .fontSize(20)
    .fillColor("#111111")
    .text(article.title, MARGIN, ctx.y, {
      width: CONTENT_WIDTH,
      align: "left",
      lineGap: 3,
    });
  const titleHeight = doc.heightOfString(article.title, {
    width: CONTENT_WIDTH,
    font: FONT_NAMES.bodyBold,
    size: 20,
    lineGap: 3,
  });
  ctx.y += titleHeight + 8;

  // Subtitle
  if (article.subtitle) {
    doc
      .font(FONT_NAMES.bodyItalic)
      .fontSize(12)
      .fillColor("#555555")
      .text(article.subtitle, MARGIN, ctx.y, {
        width: CONTENT_WIDTH,
        align: "left",
        lineGap: 2,
      });
    const subHeight = doc.heightOfString(article.subtitle, {
      width: CONTENT_WIDTH,
      font: FONT_NAMES.bodyItalic,
      size: 12,
      lineGap: 2,
    });
    ctx.y += subHeight + 8;
  }

  // Author + date row
  const metaParts: string[] = [];
  if (article.author) {
    metaParts.push(
      article.authorHandle && article.authorHandle !== article.author
        ? `${article.author} (@${article.authorHandle})`
        : article.author,
    );
  }
  if (article.publishedAt) {
    try {
      const d = new Date(article.publishedAt);
      if (!isNaN(d.getTime())) {
        metaParts.push(
          d.toLocaleDateString("en-US", {
            year: "numeric",
            month: "long",
            day: "numeric",
          }),
        );
      }
    } catch {
      /* ignore */
    }
  }
  if (metaParts.length) {
    doc
      .font(FONT_NAMES.body)
      .fontSize(10)
      .fillColor("#6b7280")
      .text(metaParts.join("  •  "), MARGIN, ctx.y, {
        width: CONTENT_WIDTH,
        align: "left",
      });
    const metaH = doc.heightOfString(metaParts.join("  •  "), {
      width: CONTENT_WIDTH,
      font: FONT_NAMES.body,
      size: 10,
    });
    ctx.y += metaH + 6;
  }

  // Source URL
  doc
    .font(FONT_NAMES.body)
    .fontSize(8)
    .fillColor("#9ca3af")
    .text(article.sourceUrl, MARGIN, ctx.y, {
      width: CONTENT_WIDTH,
      align: "left",
      link: article.sourceUrl,
    });
  const urlH = doc.heightOfString(article.sourceUrl, {
    width: CONTENT_WIDTH,
    font: FONT_NAMES.body,
    size: 8,
  });
  ctx.y += urlH + 8;

  // Divider after the metadata header
  ctx.doc
    .moveTo(MARGIN, ctx.y)
    .lineTo(MARGIN + CONTENT_WIDTH, ctx.y)
    .strokeColor("#dddddd")
    .lineWidth(0.5)
    .stroke();
  ctx.y += 12;
}

async function writeCoverImage(
  ctx: PdfBuildContext,
  url: string,
) {
  // Same as writeImage but uses larger max dimensions and no caption.
  if (looksLikeSvg(url)) return;
  const fetched = await fetchImageBuffer(url);
  if (!fetched) return;

  const maxW = CONTENT_WIDTH;
  const maxH = PAGE.height * 0.4;
  // We'll let pdfkit pick the size since we may not have parsed dims.
  // Use width-first scaling.
  let displayW = maxW;

  // Try to compute aspect ratio from buffer headers (same logic as writeImage)
  let intrinsicW = 0;
  let intrinsicH = 0;
  try {
    const b = fetched.buffer;
    if (b.length >= 24 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
      let i = 2;
      while (i < b.length - 9) {
        if (b[i] !== 0xff) {
          i++;
          continue;
        }
        const marker = b[i + 1];
        if (
          marker >= 0xc0 &&
          marker <= 0xcf &&
          marker !== 0xc4 &&
          marker !== 0xc8 &&
          marker !== 0xcc
        ) {
          intrinsicH = b.readUInt16BE(i + 5);
          intrinsicW = b.readUInt16BE(i + 7);
          break;
        }
        const segLen = b.readUInt16BE(i + 2);
        i += 2 + segLen;
      }
    } else if (
      b.length >= 24 &&
      b[0] === 0x89 &&
      b[1] === 0x50 &&
      b[2] === 0x4e &&
      b[3] === 0x47
    ) {
      intrinsicW = b.readUInt32BE(16);
      intrinsicH = b.readUInt32BE(20);
    }
  } catch {
    /* ignore */
  }

  let displayH = intrinsicW && intrinsicH
    ? (displayW * intrinsicH) / intrinsicW
    : displayW * 0.5;

  if (displayH > maxH) {
    const ratio = maxH / displayH;
    displayH = maxH;
    displayW = displayW * ratio;
  }

  ensureSpace(ctx, displayH + 16);
  ctx.y += 4;
  try {
    ctx.doc.image(fetched.buffer, MARGIN + (CONTENT_WIDTH - displayW) / 2, ctx.y, {
      width: displayW,
    });
    ctx.y += displayH + 12;
  } catch {
    /* ignore — skip cover if it can't be embedded */
  }
}

/**
 * Footer drawn on every page: page number on the right, source attribution on the left.
 * Called via the doc's `pageAdded` event AND once for the first page (which
 * doesn't trigger `pageAdded`).
 */
function writeFooter(doc: PDFDocument.PDFDocument, article: ExtractedArticle) {
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const isLastPage = i === range.start + range.count - 1;
    doc
      .font(FONT_NAMES.body)
      .fontSize(8)
      .fillColor("#9ca3af")
      .text(
        `Saved from ${article.source === "x" ? "X" : "Substack"}  •  Page ${i + 1} of ${range.count}`,
        MARGIN,
        PAGE.height - 36,
        {
          width: CONTENT_WIDTH,
          align: isLastPage ? "right" : "right",
        },
      );
  }
}

/**
 * Render an `ExtractedArticle` to a PDF as a Node Buffer.
 *
 * The function is fully async because each image is fetched over HTTP
 * before being embedded.
 */
export async function generatePdf(
  article: ExtractedArticle,
): Promise<Buffer> {
  const doc = new PDFDocument({
    size: [PAGE.width, PAGE.height],
    margins: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN },
    bufferPages: true,
    info: {
      Title: article.title,
      Author: article.author || article.authorHandle || "Unknown",
      Subject: article.subtitle || article.title,
      Keywords: article.source,
      Creator: "Substack & X → PDF Converter",
    },
  });

  // Register Unicode-capable TTFs so bullet glyphs, em dashes, curly
  // quotes, and other non-WinAnsi characters render correctly.
  registerUnicodeFonts(doc);

  const ctx: PdfBuildContext = {
    doc,
    article,
    y: MARGIN,
    pageBottom: PAGE.height - MARGIN,
  };

  // --- Header (title / author / date / URL) -----------------------------
  writeHeader(ctx, article);

  // --- Optional warning banner -------------------------------------------
  if (article.warning) {
    writeNote(ctx, article.warning);
  }

  // --- Cover image --------------------------------------------------------
  if (article.coverImageUrl) {
    await writeCoverImage(ctx, article.coverImageUrl);
  }

  // --- Body blocks --------------------------------------------------------
  for (const block of article.blocks) {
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
        writeList(ctx, block.items, block.ordered);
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
        await writeImage(ctx, block.url, block.caption, block.alt);
        break;
    }
  }

  // --- Footers on every page ---------------------------------------------
  writeFooter(doc, article);
  doc.end();

  // Collect the PDF stream into a Buffer
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", (e: Error) => reject(e));
  });
}

/** Build a safe filename for the download from the article title. */
export function buildFilename(article: ExtractedArticle): string {
  const base = (article.title || "article")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 80)
    .replace(/^-|-$/g, "");
  return `${base || "article"}.pdf`;
}
