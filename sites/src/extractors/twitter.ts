import { sourceFetch, readJson, readText } from "../remote";
import type { Block, ExtractedArticle, InlineRun } from "./types";
import { ExtractionError } from "./types";
import { estimateXReadingMinutes, fetchFxArticle } from "./x-article";

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/**
 * X's public syndication endpoint — the same one the embedded-tweet
 * widget uses on third-party sites, so it needs no authentication.
 *
 * Its response shape has drifted over time. Two fields that moved and
 * silently broke the old extractor:
 *   - media now lives in `mediaDetails` (and `photos`); the objects left
 *     in `entities.media` no longer carry `media_url_https`, so every
 *     image was dropped from the PDF;
 *   - quoted posts are under `quoted_tweet`, not `quoted_status`.
 *
 * Article bodies never come from here (only title/preview/cover). The
 * full body comes from the public FxTwitter mirror (see x-article.ts).
 */
const SYNDICATION_BASE = "https://cdn.syndication.twimg.com";
interface MediaDetail {
  type?: string;
  media_url_https?: string;
  ext_alt_text?: string | null;
  url?: string;
  expanded_url?: string;
  indices?: [number, number];
  video_info?: { variants?: Array<{ url?: string; content_type?: string; bitrate?: number }> };
}

interface TweetUser {
  name?: string;
  screen_name?: string;
}

interface TweetArticle {
  title?: string;
  preview_text?: string;
  rest_id?: string;
  cover_media?: { media_info?: { original_img_url?: string } };
}

interface TweetResponse {
  id_str?: string;
  text?: string;
  full_text?: string;
  created_at?: string;
  display_text_range?: [number, number];
  user?: TweetUser;
  entities?: {
    media?: MediaDetail[];
    urls?: Array<{ url?: string; expanded_url?: string; display_url?: string }>;
  };
  extended_entities?: { media?: MediaDetail[] };
  mediaDetails?: MediaDetail[];
  photos?: Array<{ url?: string; width?: number; height?: number }>;
  article?: TweetArticle;
  quoted_tweet?: TweetResponse;
  quoted_status?: TweetResponse;
  /** Present when the post is a long-form "note" whose full body the
   *  syndication endpoint does not return. */
  note_tweet?: { id?: string; text?: string };
  favorite_count?: number;
  conversation_count?: number;
}

export interface ParsedXUrl {
  kind: "tweet" | "article";
  id: string;
  handle?: string;
}

/**
 * Parse an X URL.
 *
 * Accepts x.com and twitter.com, `/status/{id}` (with or without a
 * trailing `/photo/1` etc.), and the two article URL shapes.
 */
export function parseXUrl(rawUrl: string): ParsedXUrl | null {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^www\./, "");
  if (host !== "x.com" && host !== "twitter.com" && host !== "mobile.twitter.com") {
    return null;
  }

  const parts = u.pathname.split("/").filter(Boolean);

  if (parts[0] === "i" && parts[1] === "article" && /^\d{1,24}$/.test(parts[2]??"")) {
    return { kind: "article", id: parts[2] };
  }
  // /{user}/status/{id}[/photo/1]
  const statusIdx = parts.indexOf("status");
  if (statusIdx > 0 && parts[statusIdx + 1]) {
    const id = /^\d{1,24}$/.test(parts[statusIdx + 1]) ? parts[statusIdx + 1] : "";
    if (id) return { kind: "tweet", id, handle: parts[0] };
  }
  if (parts[1] === "article" && /^\d{1,24}$/.test(parts[2]??"")) {
    return { kind: "article", id: parts[2], handle: parts[0] };
  }
  return null;
}

async function fetchTweetJson(tweetId: string): Promise<TweetResponse> {
  const url = `${SYNDICATION_BASE}/tweet-result?id=${encodeURIComponent(
    tweetId,
  )}&token=SECRET_TOKEN&lang=en&dnt=true`;
  let res: Response;
  try {
    res = await sourceFetch(url, { headers: { "User-Agent": USER_AGENT } });
  } catch (err) {
    throw new ExtractionError(
      `Could not reach X: ${(err as Error).message}`,
      err,
    );
  }
  if (res.status === 404) {
    throw new ExtractionError(
      `Post ${tweetId} was not found. It may be deleted, private, or from a protected account.`,
    );
  }
  if (!res.ok) throw new ExtractionError(`X returned HTTP ${res.status}.`);

  const data = (await readJson<unknown>(res)) as TweetResponse;
  if (!data?.id_str) throw new ExtractionError("X returned an empty response for that post.");
  return data;
}

/** All media attached to a post, across the old and new field names. */
function mediaOf(tweet: TweetResponse): MediaDetail[] {
  const details = tweet.mediaDetails ?? tweet.extended_entities?.media ?? [];
  if (details.some((m) => m.media_url_https)) return details;
  // Last resort: the `photos` array carries bare URLs.
  return (tweet.photos ?? [])
    .filter((p) => p.url)
    .map((p) => ({ type: "photo", media_url_https: p.url }));
}

/** X escapes these three characters in post text. `&amp;` goes last so that
 *  a post that really says "&lt;" keeps it. */
function decodeXEntities(text: string): string {
  return text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/**
 * The visible body of a post.
 *
 * `text` has the media's t.co link appended, and `display_text_range`
 * marks where the human-written part ends — trimming to it removes the
 * stray "https://t.co/…" that used to end every converted post.
 */
function bodyText(tweet: TweetResponse): string {
  const note = tweet.note_tweet?.text;
  // X counts the range in whole characters, so an emoji is one, not two as in
  // a JavaScript string. It describes the short text, never the long note.
  const chars = Array.from(note || tweet.full_text || tweet.text || "");
  const range = tweet.display_text_range;
  const visible =
    !note && range && range.length === 2 && range[1] <= chars.length
      ? chars.slice(range[0], range[1])
      : chars;
  let text = decodeXEntities(visible.join(""));

  for (const u of tweet.entities?.urls ?? []) {
    if (u.url && u.expanded_url) text = text.split(u.url).join(u.expanded_url);
  }
  // Drop any media links that survived the range trim.
  for (const m of mediaOf(tweet)) {
    if (m.url) text = text.split(m.url).join("");
  }
  return text.trim();
}

const URL_RE = /https?:\/\/[^\s]+/g;

/** Split text into runs so URLs become clickable links in the PDF. */
function linkifyRuns(text: string): InlineRun[] {
  const runs: InlineRun[] = [];
  let last = 0;
  for (const match of text.matchAll(URL_RE)) {
    const start = match.index ?? 0;
    if (start > last) runs.push({ text: text.slice(last, start) });
    // Trailing punctuation belongs to the sentence, not to the URL.
    const url = match[0].replace(/[.,;:)\]]+$/, "");
    runs.push({ text: url, link: url });
    last = start + url.length;
  }
  if (last < text.length) runs.push({ text: text.slice(last) });
  return runs;
}

function paragraphsFrom(text: string): Block[] {
  return text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => ({ type: "paragraph" as const, text: p, runs: linkifyRuns(p) }));
}

function mediaBlocks(tweet: TweetResponse): Block[] {
  const blocks: Block[] = [];
  for (const m of mediaOf(tweet)) {
    const url = m.media_url_https;
    if (!url) continue;
    const alt = m.ext_alt_text || undefined;
    const isVideo = m.type === "video" || m.type === "animated_gif";
    blocks.push({
      type: "image",
      // X serves the full-resolution original from the `?name=large` form.
      url: url.includes("?") ? url : `${url}?name=large`,
      caption: isVideo
        ? m.type === "video"
          ? "Video — still frame; open the post to watch"
          : "Animated GIF — still frame"
        : undefined,
      alt,
    });
  }
  return blocks;
}

function quotedBlocks(tweet: TweetResponse): Block[] {
  const quoted = tweet.quoted_tweet ?? tweet.quoted_status;
  if (!quoted) return [];
  const text = bodyText(quoted);
  if (!text) return [];
  const who = quoted.user
    ? `${quoted.user.name ?? ""}${quoted.user.screen_name ? ` (@${quoted.user.screen_name})` : ""}`
    : "";
  return [
    {
      type: "quote",
      text: who ? `${who}\n${text}` : text,
    },
    ...mediaBlocks(quoted),
  ];
}

export async function extractXTweet(url: string): Promise<ExtractedArticle> {
  const parsed = parseXUrl(url);
  if (!parsed || parsed.kind !== "tweet") throw new ExtractionError("Not a post URL.");

  const tweet = await fetchTweetJson(parsed.id);
  const user = tweet.user;
  const author = user?.name || (parsed.handle ? `@${parsed.handle}` : undefined);

  // --- A post that links to an X article ------------------------------
  // Syndication only gives title/preview/cover. The full body comes
  // from the public FxTwitter mirror (no login needed). If the mirror
  // has no body we fall back to the old preview-only output.
  if (tweet.article) {
    const article = tweet.article;
    const fx = await fetchFxArticle(parsed.id, user?.screen_name ?? parsed.handle);
    if (fx) {
      const postBody = bodyText(tweet);
      const trailer: Block[] = [...paragraphsFrom(postBody), ...mediaBlocks(tweet)];
      const blocks: Block[] = [
        ...fx.blocks,
        ...(trailer.length
          ? [{ type: "divider" } as Block, { type: "heading", level: 2, text: "Original post" } as Block, ...trailer]
          : []),
      ];
      return {
        source: "x",
        sourceUrl: url,
        title: fx.title || article.title || "Untitled X article",
        author,
        authorHandle: user?.screen_name ?? parsed.handle,
        publishedAt: tweet.created_at,
        coverImageUrl: fx.coverUrl ?? article.cover_media?.media_info?.original_img_url,
        blocks,
        readingMinutes: estimateXReadingMinutes(blocks),
      };
    }
    const blocks: Block[] = [];
    const preview = article.preview_text?.trim();
    if (preview) blocks.push({ type: "quote", text: preview });
    blocks.push({
      type: "note",
      text:
        "The full body of this X article could not be loaded, " +
        "so this PDF contains its title, cover image and preview text. Open the original " +
        "link to read the rest.",
    });

    const postBody = bodyText(tweet);
    const rest: Block[] = [...paragraphsFrom(postBody), ...mediaBlocks(tweet)];
    if (rest.length) {
      blocks.push({ type: "divider" }, { type: "heading", level: 2, text: "Original post" }, ...rest);
    }

    return {
      source: "x",
      sourceUrl: url,
      title: article.title || "Untitled X article",
      author,
      authorHandle: user?.screen_name ?? parsed.handle,
      publishedAt: tweet.created_at,
      coverImageUrl: article.cover_media?.media_info?.original_img_url,
      blocks,
      warning: "The full X article body could not be loaded; only the preview is included.",
    };
  }

  // --- A normal post ---------------------------------------------------
  const text = bodyText(tweet);
  const blocks: Block[] = [
    ...paragraphsFrom(text),
    ...quotedBlocks(tweet),
    ...mediaBlocks(tweet),
  ];

  if (!blocks.length) {
    throw new ExtractionError("That post has no text or media we can extract.");
  }

  // Title: the first sentence or the first ~100 characters of the post.
  const flat = text.replace(URL_RE, "").replace(/\s+/g, " ").trim();
  const firstSentence = flat.split(/(?<=[.!?])\s/)[0] ?? flat;
  const base = firstSentence.length > 12 && firstSentence.length <= 110 ? firstSentence : flat;
  const title =
    (base.length > 110 ? `${base.slice(0, 110).trimEnd()}…` : base) ||
    `Post by @${user?.screen_name ?? parsed.handle ?? "unknown"}`;

  const media = mediaOf(tweet);

  return {
    source: "x",
    sourceUrl: url,
    title,
    author,
    authorHandle: user?.screen_name ?? parsed.handle,
    publishedAt: tweet.created_at,
    coverImageUrl: undefined, // media is rendered inline, in post order
    blocks,
    warning:
      tweet.note_tweet && !tweet.note_tweet.text
        ? "This is a long-form X post. X's public API only returns the first part of the " +
          "text, so the PDF may be shorter than the original."
        : media.some((m) => m.type === "video")
          ? "Videos can't be embedded in a PDF; a still frame is included instead."
          : undefined,
  };
}

/**
 * Direct article URLs (x.com/i/article/{id}). The syndication endpoint
 * can't resolve these, but the FxTwitter mirror can in case the id is a
 * tweet id; otherwise explain the limitation.
 */
export async function extractXArticle(
  url: string,
  parsed: ParsedXUrl,
): Promise<ExtractedArticle> {
  try {
    const tweet = await fetchTweetJson(parsed.id);
    if (tweet.article && tweet.id_str) {
      return await extractXTweet(
        `https://x.com/${tweet.user?.screen_name ?? "i"}/status/${tweet.id_str}`,
      );
    }
  } catch {
    /* fall through to the FxTwitter mirror attempt below */
  }

  // The article rest_id sometimes resolves through the mirror as well.
  try {
    const fx = await fetchFxArticle(parsed.id, parsed.handle);
    if (fx && fx.blocks.length) {
      return {
        source: "x",
        sourceUrl: url,
        title: fx.title || "Untitled X article",
        authorHandle: parsed.handle,
        coverImageUrl: fx.coverUrl,
        blocks: fx.blocks,
        readingMinutes: estimateXReadingMinutes(fx.blocks),
      };
    }
  } catch {
    /* fall through to the explanation below */
  }

  throw new ExtractionError(
    "Could not load that X article. " +
      "Paste the link to the post that shares the article instead — that one includes its " +
      "title, cover image and full text.",
  );
}

export async function extractX(url: string): Promise<ExtractedArticle> {
  const parsed = parseXUrl(url);
  if (!parsed) {
    throw new ExtractionError(
      "Could not read that X link. Expected x.com/{user}/status/{id} or x.com/i/article/{id}.",
    );
  }
  return parsed.kind === "article" ? extractXArticle(url, parsed) : extractXTweet(url);
}
