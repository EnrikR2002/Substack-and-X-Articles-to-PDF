/**
 * Shared types for article extraction.
 *
 * The output is a normalized structure that the PDF generator consumes,
 * so adding a new source (e.g. Medium, Ghost) only requires writing a
 * new extractor that returns an `ExtractedArticle`.
 *
 * `Block` is a discriminated union. `paragraph`, `heading`, `list`, and
 * `table` blocks support inline styling via `runs`, which is an array
 * of `InlineRun` objects. Each run carries the text plus optional
 * formatting flags (`bold`, `italic`, `superscript`) and an optional
 * `link` URL. When `runs` is provided the PDF generator renders the
 * block with mixed inline styling; when only `text` is provided it
 * renders with the default font for that block type.
 */

export interface InlineRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  /** Render with smaller font + raised baseline (used for footnote refs) */
  superscript?: boolean;
  /** If set, the run is a clickable link to this URL */
  link?: string;
}

export interface ListItem {
  /** Plain-text representation (always present; used as fallback) */
  text: string;
  /** Optional structured runs for inline styling (bold, italic, superscript) */
  runs?: InlineRun[];
  /** Optional nested children — rendered with deeper indentation */
  children?: ListItem[];
  /** Whether `children` came from an <ol> (numbered) or a <ul> (bulleted) */
  childrenOrdered?: boolean;
}

export interface TableCell {
  text: string;
  runs?: InlineRun[];
  /** Header cells render bold and centered */
  header?: boolean;
}

export interface TableRow {
  cells: TableCell[];
}

export type Block =
  | { type: "heading"; level: 1 | 2 | 3 | 4; text: string; runs?: InlineRun[] }
  | { type: "paragraph"; text: string; runs?: InlineRun[] }
  | { type: "quote"; text: string; runs?: InlineRun[] }
  | { type: "list"; ordered: boolean; items: ListItem[]; start?: number }
  | {
      type: "image";
      url: string;
      /** Tried when `url` can't be fetched — e.g. the full-resolution
       *  original is gone but the CDN thumbnail still resolves. */
      fallbackUrl?: string;
      caption?: string;
      alt?: string;
    }
  | { type: "code"; text: string }
  | { type: "table"; rows: TableRow[]; caption?: string }
  | { type: "divider" }
  | { type: "note"; text: string };

export interface ExtractedArticle {
  /** Source platform, used for the PDF footer */
  source: "substack" | "x" | "twitter" | "manual";
  /** Original URL the user pasted */
  sourceUrl: string;
  /** Article title (may be the tweet text for short tweets) */
  title: string;
  /** Optional subtitle / preview text */
  subtitle?: string;
  /** Author display name, e.g. "Scott Alexander" or "@trq212" */
  author?: string;
  /** Author handle / slug, e.g. "astralcodexten" */
  authorHandle?: string;
  /** ISO date string if available */
  publishedAt?: string;
  /** Cover / hero image URL if present */
  coverImageUrl?: string;
  /** Body content as a sequence of blocks */
  blocks: Block[];
  /** Estimated reading time in minutes, shown in the PDF header */
  readingMinutes?: number;
  /** Optional warning shown to the user (e.g. partial extraction) */
  warning?: string;
}

export class ExtractionError extends Error {
  constructor(message: string, public cause?: unknown) {
    super(message);
    this.name = "ExtractionError";
  }
}
