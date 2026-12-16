import { sourceFetch, readJson, readText } from "../remote";
import type { Block, InlineRun } from "./types";

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/**
 * Public tweet mirror (FixUpX / FxTwitter API). Returns the same tweet
 * payload as syndication plus — for posts that embed an X Article — the
 * full article body as Draft.js `content.blocks`/`entityMap`, which the
 * syndication endpoint never returns. No auth needed.
 *
 * Two hosts serve the same API; we try both.
 */
const FX_MIRRORS = ["https://api.fxtwitter.com", "https://api.fixupx.com"];

const FETCH_TIMEOUT_MS = 15000;

async function fetchJson(url: string, timeoutMs = FETCH_TIMEOUT_MS): Promise<unknown> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await sourceFetch(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await readJson<unknown>(res)) as unknown;
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ */
/*  Draft.js raw content (tweet.article.content)                       */
/* ------------------------------------------------------------------ */

/**
 * Important quirk: `entityMap` is an ARRAY of `{ key, value }` pairs and
 * `entityRanges[].key` refers to the POSITION in that array (0-based),
 * NOT to the `key` string on the entry. Verified against a live article:
 * the first atomic block carries `entityRanges: [{key: 0, ...}]` while
 * entry 0's `key` field is "12".
 */
export interface FxDraftBlock {
  key?: string;
  text?: string;
  type?: string;
  data?: {
    urls?: Array<{ fromIndex: number; text: string; toIndex: number }>;
    mentions?: Array<{ fromIndex: number; text: string; toIndex: number }>;
  };
  entityRanges?: Array<{ key: number; offset: number; length: number }>;
  inlineStyleRanges?: Array<{ offset: number; length: number; style: string }>;
}

export interface FxEntityValue {
  type?: string;
  data?: {
    url?: string;
    tweetId?: string;
    markdown?: string;
    caption?: string;
    mediaItems?: Array<{ mediaId?: string }>;
  };
}

export interface FxArticleContent {
  blocks?: FxDraftBlock[];
  entityMap?: Array<{ key?: string; value?: FxEntityValue } | FxEntityValue>;
}

/** mediaId -> original image URL, from `tweet.article.media_entities`. */
export type FxMediaIndex = Map<string, string>;

/** Resolve an Fx `entityMap` array into index -> entity value. */
export function fxEntityByIndex(entityMap: FxArticleContent["entityMap"]): FxEntityValue[] {
  if (!Array.isArray(entityMap)) return [];
  return entityMap.map((entry) => {
    if (entry && typeof entry === "object" && "value" in entry) {
      return ((entry as { value?: FxEntityValue }).value ?? {}) as FxEntityValue;
    }
    return (entry ?? {}) as FxEntityValue;
  });
}

export function fxMediaIndex(article: {
  media_entities?: Array<{ media_id?: string; media_info?: { original_img_url?: string } }>;
}): FxMediaIndex {
  const map: FxMediaIndex = new Map();
  for (const m of article?.media_entities ?? []) {
    const url = m?.media_info?.original_img_url;
    if (m?.media_id && url) map.set(String(m.media_id), url);
  }
  return map;
}
/**
 * Build styled link runs for one Draft.js text block, merging Bold/Italic
 * inline styles, LINK entities, and the `data.urls` / `data.mentions`
 * plain-text URL hints the API attaches.
 */
export function fxInlineRuns(block: FxDraftBlock, entities: FxEntityValue[]): InlineRun[] {
  const text = block.text ?? "";
  if (!text.trim()) return [];
  const n = text.length;
  const bold = new Array<boolean>(n).fill(false);
  const italic = new Array<boolean>(n).fill(false);
  const links = new Array<string | undefined>(n).fill(undefined);

  const paint = (offset: number, length: number, apply: (i: number) => void) => {
    const start = Math.max(0, offset);
    const end = Math.min(n, offset + length);
    for (let i = start; i < end; i++) apply(i);
  };

  for (const r of block.inlineStyleRanges ?? []) {
    if (typeof r.offset !== "number" || typeof r.length !== "number") continue;
    const style = String(r.style ?? "").toUpperCase();
    if (style.includes("BOLD")) paint(r.offset, r.length, (i) => (bold[i] = true));
    if (style.includes("ITALIC") || style.includes("UNDERLINE"))
      paint(r.offset, r.length, (i) => (italic[i] = true));
  }

  for (const er of block.entityRanges ?? []) {
    if (typeof er.offset !== "number" || typeof er.length !== "number") continue;
    const entity = entities[er.key];
    const url = entity?.type === "LINK" ? entity?.data?.url : undefined;
    if (url) paint(er.offset, er.length, (i) => (links[i] = url));
  }

  // Plain-text URL hints (e.g. "grok.com") -> https:// links.
  for (const u of block.data?.urls ?? []) {
    if (typeof u.fromIndex === "number" && typeof u.toIndex === "number" && u.text) {
      const href = /^https?:\/\//i.test(u.text) ? u.text : `https://${u.text}`;
      paint(u.fromIndex, u.toIndex - u.fromIndex, (i) => {
        if (!links[i]) links[i] = href;
      });
    }
  }
  for (const m of block.data?.mentions ?? []) {
    if (typeof m.fromIndex === "number" && typeof m.toIndex === "number" && m.text) {
      const href = `https://x.com/${m.text.replace(/^@/, "")}`;
      paint(m.fromIndex, m.toIndex - m.fromIndex, (i) => {
        if (!links[i]) links[i] = href;
      });
    }
  }

  const runs: InlineRun[] = [];
  let i = 0;
  while (i < n) {
    let j = i + 1;
    while (
      j < n &&
      bold[j] === bold[i] &&
      italic[j] === italic[i] &&
      links[j] === links[i]
    ) {
      j++;
    }
    const run: InlineRun = { text: text.slice(i, j) };
    if (bold[i]) run.bold = true;
    if (italic[i]) run.italic = true;
    if (links[i]) run.link = links[i];
    runs.push(run);
    i = j;
  }
  return runs;
}

/** Strip ``` fences from MARKDOWN entities; keep the inner code text. */
export function fxMarkdownToCode(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  if (lines.length && /^```/.test(lines[0].trim())) lines.shift();
  while (lines.length && lines[lines.length - 1].trim() === "```") lines.pop();
  return lines.join("\n").replace(/^\n+|\n+$/g,"");
}
/**
 * Convert Draft.js article content into normalised `Block[]`.
 * unstyled -> paragraph, header-* -> heading, blockquote -> quote,
 * list items -> grouped lists, atomic MEDIA -> image, MARKDOWN -> code,
 * DIVIDER -> divider, TWEET -> note with link, LINK -> linked paragraph.
 */
export function fxContentToBlocks(
  content: FxArticleContent | undefined | null,
  mediaIndex: FxMediaIndex,
): Block[] {
  if (!content || !Array.isArray(content.blocks) || !content.blocks.length) return [];
  const entities = fxEntityByIndex(content.entityMap);
  const blocks: Block[] = [];
  let pending: { type: "list"; ordered: boolean; items: { text: string; runs?: InlineRun[] }[] } | null = null;
  const flush = () => {
    if (pending && pending.items.length) blocks.push(pending);
    pending = null;
  };
  for (const b of content.blocks) {
    const text = b.text ?? "";
    const type = b.type ?? "unstyled";
    if (type === "unordered-list-item" || type === "ordered-list-item") {
      const ordered = type === "ordered-list-item";
      if (!pending || pending.ordered !== ordered) {
        flush();
        pending = { type: "list", ordered, items: [] };
      }
      if (text) {
        const runs = fxInlineRuns({ ...b, text }, entities);
        pending.items.push(runs.length ? { text, runs } : { text });
      }
      continue;
    }
    flush();
    if (type === "atomic") {
      const er = (b.entityRanges ?? [])[0];
      const entity = typeof er?.key === "number" ? entities[er.key] : undefined;
      if (!entity) continue;
      if (entity.type === "DIVIDER") blocks.push({ type: "divider" });
      else if (entity.type === "MEDIA") {
        for (const item of entity.data?.mediaItems ?? []) {
          const url = item.mediaId ? mediaIndex.get(String(item.mediaId)) : undefined;
          if (url) blocks.push({ type: "image", url, caption: entity.data?.caption || undefined });
        }
      } else if (entity.type === "MARKDOWN") {
        const md = entity.data?.markdown ?? "";
        if (md.trim()) blocks.push({ type: "code", text: fxMarkdownToCode(md) });
      } else if (entity.type === "TWEET" && entity.data?.tweetId) {
        blocks.push({ type: "note", text: `Embedded post: https://x.com/i/status/${entity.data.tweetId}` });
      } else if (entity.type === "LINK" && entity.data?.url) {
        const label = text || entity.data.url;
        blocks.push({ type: "paragraph", text: label, runs: [{ text: label, link: entity.data.url }] });
      }
      continue;
    }
    if (type.startsWith("header-")) {
      if (!text.trim()) continue;
      const level = (type === "header-one" ? 1 : type === "header-two" ? 2 : 3) as 1 | 2 | 3;
      const runs = fxInlineRuns({ ...b, text }, entities);
      blocks.push(runs.length ? { type: "heading", level, text, runs } : { type: "heading", level, text });
      continue;
    }
    if (type === "blockquote") {
      if (!text.trim()) continue;
      const runs = fxInlineRuns({ ...b, text }, entities);
      blocks.push(runs.length ? { type: "quote", text, runs } : { type: "quote", text });
      continue;
    }
    if (type === "code-block") {
      if (!text.trim()) continue;
      blocks.push({ type: "code", text });
      continue;
    }
    if (!text.trim()) continue;
    const endRuns = fxInlineRuns({ ...b, text }, entities);
    blocks.push(endRuns.length ? { type: "paragraph", text, runs: endRuns } : { type: "paragraph", text });
  }
  flush();
  return blocks;
}

/** FxTwitter API tweet wrapper — only the fields we need. */
export interface FxTweetResponse {
  code?: number;
  tweet?: {
    article?: {
      id?: string;
      title?: string;
      cover_media?: { media_info?: { original_img_url?: string } };
      media_entities?: Array<{ media_id?: string; media_info?: { original_img_url?: string } }>;
      content?: FxArticleContent;
    };
  };
}

export interface FxArticleResult {
  title?: string;
  coverUrl?: string;
  blocks: Block[];
}

/**
 * Full X Article body via the public FxTwitter/FixUpX mirror.
 * Null when the mirror has no usable body (caller falls back).
 */
export async function fetchFxArticle(tweetId: string, handle?: string): Promise<FxArticleResult | null> {
  const user = handle && handle !== "i" ? handle : "i";
  const path = `/${encodeURIComponent(user)}/status/${encodeURIComponent(tweetId)}`;
  let lastError: unknown = null;
  for (const base of FX_MIRRORS) {
    try {
      const data = (await fetchJson(`${base}${path}`)) as FxTweetResponse;
      const article = data?.tweet?.article;
      if (!article?.content) continue;
      const blocks = fxContentToBlocks(article.content, fxMediaIndex(article));
      if (!blocks.length) continue;
      return {
        title: article.title,
        coverUrl: article.cover_media?.media_info?.original_img_url,
        blocks,
      };
    } catch (err) {
      lastError = err;
    }
  }
  if (lastError) console.warn("[twitter] FxTwitter mirror fetch failed:", lastError);
  return null;
}

/** Rough reading time from the extracted blocks (200 wpm). */
export function estimateXReadingMinutes(blocks: Block[]): number | undefined {
  let words = 0;
  for (const block of blocks) {
    if (
      block.type === "paragraph" ||
      block.type === "heading" ||
      block.type === "quote" ||
      block.type === "code" ||
      block.type === "note"
    ) {
      words += block.text.split(/\s+/).filter(Boolean).length;
    } else if (block.type === "list") {
      for (const item of block.items) words += item.text.split(/\s+/).filter(Boolean).length;
    } else if (block.type === "table") {
      for (const row of block.rows)
        for (const cell of row.cells) words += cell.text.split(/\s+/).filter(Boolean).length;
    }
  }
  if (!words) return undefined;
  return Math.max(1, Math.round(words / 200));
}

