/**
 * Font registration + Unicode-safe text handling for the PDF generator.
 *
 * ── Why this module exists ────────────────────────────────────────────
 *
 * pdfkit ships with the 14 "Standard" PDF fonts (Helvetica, Times,
 * Courier, …). They use WinAnsiEncoding, which covers Latin-1 and
 * little else — no Greek (α, β, 5α-reductase), no arrows (→), no
 * geometric bullets (○, ▪), no proper em dashes or curly quotes.
 *
 * So we register real TrueType files under custom names. Two rules that
 * the previous implementation got wrong and that caused hard crashes:
 *
 *   1. `doc.registerFont(name, file)` is PER DOCUMENT. Caching a
 *      "fonts are registered" flag at module scope means the *second*
 *      PDF the server generates has no registered fonts at all, and
 *      `doc.font("Body-Bold")` then makes pdfkit treat the name as a
 *      file path — producing
 *          ENOENT: no such file or directory, open 'Body-Bold'
 *      This was the reported bug: the first conversion after a server
 *      start worked, every one after it failed.
 *
 *   2. The font files must actually exist. The old code only looked in
 *      Linux paths (/usr/share/fonts/...), so on Windows/macOS nothing
 *      ever registered and *every* conversion hit the same ENOENT.
 *
 * The fix on both counts: fonts are bundled with the repo (assets/fonts),
 * registration happens once per document, and if a file is somehow
 * missing we fall back to a Standard-14 name so the document still
 * renders instead of throwing.
 *
 * We bundle DejaVu Sans / DejaVu Sans Mono (public domain + Bitstream
 * Vera license, redistribution is fine). DejaVu has by far the widest
 * glyph coverage of the freely redistributable metric-sane families:
 * Greek, Cyrillic, arrows, math operators, geometric shapes, dashes,
 * quotes, currency, and typographic marks — everything long-form
 * Substack writing throws at us.
 */

import { Buffer } from "buffer";

/** Logical font slots used throughout the PDF generator. */
export interface FontSet {
  body: string;
  bold: string;
  italic: string;
  boldItalic: string;
  mono: string;
  monoBold: string;
  /**
   * True when real Unicode TTFs were registered. False means we fell
   * back to the Standard-14 fonts and non-Latin text will be mangled;
   * the generator adds a note to the PDF in that case.
   */
  unicode: boolean;
}

/** Names we register the TTFs under. Deliberately NOT the Standard-14
 *  names — pdfkit resolves standard names before the registry, so
 *  registering "Helvetica" would be silently ignored. */
const REGISTERED = {
  body: "Body-Regular",
  bold: "Body-Bold",
  italic: "Body-Italic",
  boldItalic: "Body-BoldItalic",
  mono: "Mono-Regular",
  monoBold: "Mono-Bold",
} as const;

/** Standard-14 fallbacks, used only if the TTFs can't be found. */
const STANDARD_FALLBACK: FontSet = {
  body: "Helvetica",
  bold: "Helvetica-Bold",
  italic: "Helvetica-Oblique",
  boldItalic: "Helvetica-BoldOblique",
  mono: "Courier",
  monoBold: "Courier-Bold",
  unicode: false,
};

const FILES = {
  body:"DejaVuSans.ttf", bold:"DejaVuSans-Bold.ttf", italic:"DejaVuSans-Oblique.ttf",
  boldItalic:"DejaVuSans-BoldOblique.ttf", mono:"DejaVuSansMono.ttf", monoBold:"DejaVuSansMono-Bold.ttf",
} as const;
let cache: Promise<Partial<Record<keyof typeof FILES, Buffer>>> | undefined;
export function loadFonts() {
  if (cache) return cache;
  cache = Promise.all(Object.entries(FILES).map(async ([key, file])=>{
    try {
      const response = await fetch("/fonts/"+file, {signal:AbortSignal.timeout(10000)});
      if(!response.ok) return [key,undefined];
      const data = Buffer.from(await response.arrayBuffer());
      return [key,data.length>10000 && data.readUInt32BE(0)===0x00010000 ? data:undefined];
    } catch {return [key,undefined];}
  })).then(entries=>{
    const out=Object.fromEntries(entries);
    if(Object.values(out).some(v=>!v))cache=undefined;
    return out;
  });
  return cache;
}

/** Minimal structural type for the bits of a pdfkit document we touch. */
interface RegistrableDoc {
  registerFont(name: string, src: Buffer): unknown;
}

/**
 * Register the Unicode fonts on `doc` and return the names to use.
 *
 * MUST be called once for every new PDFDocument — pdfkit's font registry
 * lives on the document, not on the module.
 */
export function registerFonts(doc: RegistrableDoc, paths: Awaited<ReturnType<typeof loadFonts>>): FontSet {

  // The body regular font is the one that matters most; if we can't get
  // it, don't half-register the family — fall back wholesale so the
  // document is at least typographically consistent.
  if (!paths.body) return { ...STANDARD_FALLBACK };

  const set: FontSet = { ...STANDARD_FALLBACK, unicode: true };
  const slots: (keyof typeof REGISTERED)[] = [
    "body",
    "bold",
    "italic",
    "boldItalic",
    "mono",
    "monoBold",
  ];

  for (const slot of slots) {
    const file = paths[slot];
    if (!file) continue;
    try {
      doc.registerFont(REGISTERED[slot], file);
      set[slot] = REGISTERED[slot];
    } catch {
      // Leave the Standard-14 fallback in place for this slot.
    }
  }

  // If a styled variant is missing, point it at the registered regular
  // rather than at a Standard-14 font — mixing a TTF with Helvetica
  // mid-paragraph would break Unicode rendering for that run.
  if (set.body === REGISTERED.body) {
    if (set.bold === STANDARD_FALLBACK.bold) set.bold = set.body;
    if (set.italic === STANDARD_FALLBACK.italic) set.italic = set.body;
    if (set.boldItalic === STANDARD_FALLBACK.boldItalic) set.boldItalic = set.bold;
    if (set.mono === STANDARD_FALLBACK.mono) set.mono = set.body;
    if (set.monoBold === STANDARD_FALLBACK.monoBold) set.monoBold = set.mono;
  }

  return set;
}

/* ------------------------------------------------------------------ */
/*  Glyph coverage + text sanitisation                                 */
/* ------------------------------------------------------------------ */

/**
 * Characters that are common in web writing but either aren't in the
 * font or shouldn't be in a PDF at all. Mapped to a visually equivalent
 * character the font definitely has.
 *
 * Note we deliberately do NOT map curly quotes, em/en dashes, ×, ÷, °,
 * µ, Greek letters or arrows — DejaVu has all of those and they should
 * survive into the PDF exactly as the author wrote them.
 */
const CHAR_REPLACEMENTS: Record<string, string> = {
  "\u00A0": " ", // no-break space
  "\u202F": " ", // narrow no-break space
  "\u2009": " ", // thin space
  "\u200A": " ", // hair space
  "\u2007": " ", // figure space
  "\u2060": "", // word joiner
  "\u200B": "", // zero-width space
  "\u200C": "", // zero-width non-joiner
  "\u200D": "", // zero-width joiner
  "\uFEFF": "", // BOM / zero-width no-break space
  "\u00AD": "", // soft hyphen
  "\u2028": "\n", // line separator
  "\u2029": "\n", // paragraph separator
  "\uFB01": "fi", // ligatures — pdfkit renders these fine but they break
  "\uFB02": "fl", //   text search / copy-paste out of the PDF
  "\u2011": "-", // non-breaking hyphen (missing in some builds)
  "\u2212": "\u2013", // minus sign → en dash (visually closer at text size)
};

/** Emoji / pictograph ranges — dropped rather than rendered as boxes. */
const PICTOGRAPH_RE =
  /[\u{1F000}-\u{1FAFF}\u{1F300}-\u{1F5FF}\u{1F900}-\u{1F9FF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}]/gu;


/** A predicate telling us whether the embedded font can draw a code point. */
export type CoverageFn = (codePoint: number) => boolean;

/**
 * Pull a glyph-coverage predicate out of a pdfkit document.
 *
 * pdfkit embeds each TTF with fontkit and keeps the fontkit object on
 * `doc._font.font` once the font is selected. Reading it from there
 * avoids importing fontkit ourselves (which a bundler would have to be
 * told about) while giving us the real cmap of the exact file we
 * registered. Returns null if the internals ever change shape — callers
 * then simply skip the coverage pass.
 */
export function coverageFromDoc(doc: unknown, fontName: string): CoverageFn | null {
  try {
    const d = doc as {
      font(name: string): unknown;
      _font?: { font?: { hasGlyphForCodePoint?: (cp: number) => boolean } };
    };
    d.font(fontName);
    const fk = d._font?.font;
    if (!fk || typeof fk.hasGlyphForCodePoint !== "function") return null;
    const cache = new Map<number, boolean>();
    return (cp: number) => {
      const hit = cache.get(cp);
      if (hit !== undefined) return hit;
      let ok = true;
      try {
        ok = fk.hasGlyphForCodePoint!(cp);
      } catch {
        ok = true;
      }
      cache.set(cp, ok);
      return ok;
    };
  } catch {
    return null;
  }
}

/** Is this a symbol (safe to drop when unsupported) rather than a letter
 *  or digit (worth keeping so the reader can tell something is there)? */
function isDroppableSymbol(ch: string): boolean {
  return !/[\p{L}\p{N}\p{M}]/u.test(ch);
}

/**
 * Build a text sanitiser bound to a specific font's coverage.
 *
 * The returned function makes an arbitrary string safe to draw:
 *   - normalises to NFC so combining marks compose into single glyphs
 *   - swaps invisible / exotic whitespace for ordinary spaces
 *   - strips emoji and variation selectors (a PDF has no color-emoji font)
 *   - drops any remaining symbol the font has no glyph for, so the reader
 *     never gets a row of ▯ boxes
 *   - normalises CRLF and collapses runs of blank lines
 *
 * Pass `null` for `covers` to skip the per-glyph pass (the static
 * replacement table still applies).
 */
export function makeSanitizer(covers: CoverageFn | null): (input: string) => string {
  return function sanitize(input: string): string {
    if (!input) return "";
    let s = input;

    try {
      s = s.normalize("NFC");
    } catch {
      /* malformed surrogate pairs — carry on with the raw string */
    }

    s = s.replace(/\r\n?/g, "\n");
    s = s.replace(PICTOGRAPH_RE, "");
    s = s.replace(
      /[\u00A0\u202F\u2009\u200A\u2007\u2060\u200B\u200C\u200D\uFEFF\u00AD\u2028\u2029\uFB01\uFB02\u2011\u2212]/g,
      (c) => CHAR_REPLACEMENTS[c] ?? c,
    );

    if (covers) {
      let out = "";
      for (const ch of s) {
        const cp = ch.codePointAt(0);
        if (cp === undefined) continue;
        if (cp === 10 || cp === 9 || covers(cp)) {
          out += ch;
          continue;
        }
        const mapped = CHAR_REPLACEMENTS[ch];
        if (mapped !== undefined) out += mapped;
        else if (!isDroppableSymbol(ch)) out += ch;
        // else: an uncoverable symbol — dropped silently
      }
      s = out;
    }

    // Trim trailing blanks only where a line actually ends. A run may be
    // one fragment of a longer line ("The first " followed by a linked
    // "Testosterone Kabbalah"), and stripping its trailing space would
    // glue the two words together.
    return s.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n");
  };
}
