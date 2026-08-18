import type { Block, ExtractedArticle } from "./types";
import { ExtractionError } from "./types";

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/**
 * Twitter / X syndication API. Returns the full tweet JSON including
 * media, quoted tweets, and — importantly for X articles — the linked
 * `article` object with title / cover / preview.
 *
 * The token parameter is checked by Twitter but the constant string
 * `SECRET_TOKEN` works for unauthenticated calls. This is the same
 * endpoint the embedded tweet widget uses on third-party sites.
 */
const SYNDICATION_BASE = "https://cdn.syndication.twimg.com";

interface TweetMedia {
  media_url_https?: string;
  url?: string;
  type?: string;
  alt_text?: string | null;
  ext_alt_text?: string | null;
}

interface TweetEntityUrl {
  expanded_url?: string;
  display_url?: string;
  url?: string;
}

interface TweetUser {
  name?: string;
  screen_name?: string;
  profile_image_url_https?: string;
}

interface TweetArticle {
  title?: string;
  preview_text?: string;
  rest_id?: string;
  cover_media?: {
    media_info?: {
      original_img_url?: string;
      original_img_width?: number;
      original_img_height?: number;
    };
  };
}

interface TweetResponse {
  id_str?: string;
  text?: string;
  full_text?: string;
  created_at?: string;
  user?: TweetUser;
  entities?: {
    media?: TweetMedia[];
    urls?: TweetEntityUrl[];
  };
  extended_entities?: {
    media?: TweetMedia[];
  };
  article?: TweetArticle;
  quoted_status?: TweetResponse;
}

/**
 * Parse a URL into a tweet-id / article-id pair.
 *
 * Accepts:
 *   https://x.com/{user}/status/{id}
 *   https://twitter.com/{user}/status/{id}
 *   https://x.com/i/article/{id}             (article URL — needs lookup)
 *   https://x.com/{user}/article/{id}         (rare article URL form)
 */
export interface ParsedXUrl {
  kind: "tweet" | "article";
  id: string;
  handle?: string;
}

export function parseXUrl(rawUrl: string): ParsedXUrl | null {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^www\./, "");
  if (host !== "x.com" && host !== "twitter.com") return null;

  const parts = u.pathname.split("/").filter(Boolean);

  // /i/article/{id}
  if (parts.length === 2 && parts[0] === "i" && parts[1] === "article") {
    // missing id
    return null;
  }
  if (parts.length === 3 && parts[0] === "i" && parts[1] === "article") {
    return { kind: "article", id: parts[2] };
  }
  // /{user}/status/{id}
  if (parts.length === 3 && parts[1] === "status") {
    return { kind: "tweet", id: parts[2], handle: parts[0] };
  }
  // /{user}/article/{id}
  if (parts.length === 3 && parts[1] === "article") {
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
    res = await fetch(url, {
      headers: { "User-Agent": USER_AGENT },
    });
  } catch (err) {
    throw new ExtractionError(
      `Could not reach X syndication API: ${(err as Error).message}`,
      err,
    );
  }
  if (res.status === 404) {
    throw new ExtractionError(
      `Tweet ${tweetId} was not found (HTTP 404). It may be deleted, private, or the URL is wrong.`,
    );
  }
  if (!res.ok) {
    throw new ExtractionError(
      `X syndication API returned HTTP ${res.status}.`,
    );
  }
  const data = (await res.json()) as TweetResponse;
  if (!data || !data.id_str) {
    throw new ExtractionError("X API returned an empty response.");
  }
  return data;
}

/**
 * Expand t.co short URLs to their real destinations.
 * Twitter returns the expanded URL alongside each short URL in `entities.urls`.
 */
function expandUrls(text: string, urls: TweetEntityUrl[]): string {
  let out = text;
  for (const u of urls) {
    if (u.url && u.expanded_url) {
      out = out.split(u.url).join(u.expanded_url);
    }
  }
  return out;
}

/** Strip the trailing link to the article itself — the article preview
 *  is rendered separately as a styled block. */
function stripTrailingArticleLink(
  text: string,
  articleRestId?: string,
): string {
  if (!articleRestId) return text;
  // Remove any URL that ends with /article/{id}
  return text.replace(
    new RegExp(`https?://[^\\s]*?/article/${articleRestId}\\b`, "g"),
    "",
  ).trim();
}

function buildBlocksFromTweet(tweet: TweetResponse): Block[] {
  const blocks: Block[] = [];

  const rawText = tweet.full_text || tweet.text || "";
  const urls = tweet.entities?.urls ?? [];
  const articleRestId = tweet.article?.rest_id;

  let text = expandUrls(rawText, urls);
  text = stripTrailingArticleLink(text, articleRestId);

  // Tweet text → paragraph(s). Preserve line breaks.
  if (text) {
    const paragraphs = text.split(/\n+/).filter((p) => p.trim());
    for (const p of paragraphs) {
      blocks.push({ type: "paragraph", text: p.trim() });
    }
  }

  // Quoted tweet → blockquote
  if (tweet.quoted_status) {
    const q = tweet.quoted_status;
    const qText = expandUrls(q.full_text || q.text || "", q.entities?.urls ?? []);
    const qUser = q.user ? `@${q.user.screen_name}` : "";
    blocks.push({
      type: "quote",
      text: qText.trim() + (qUser ? `\n— ${qUser}` : ""),
    });
  }

  // Media (photos / videos). For videos we use the thumbnail poster image.
  const media = tweet.extended_entities?.media ?? tweet.entities?.media ?? [];
  for (const m of media) {
    const url = m.media_url_https;
    if (!url) continue;
    const alt = m.ext_alt_text || m.alt_text || undefined;
    if (m.type === "video" || m.type === "animated_gif") {
      blocks.push({
        type: "image",
        url,
        caption: m.type === "video" ? "[Video]" : "[Animated GIF]",
        alt: alt || undefined,
      });
    } else {
      blocks.push({ type: "image", url, alt: alt || undefined });
    }
  }

  return blocks;
}

/**
 * Extract an X article's metadata from a tweet that links to it.
 * The tweet JSON contains an `article` field with title, preview text,
 * and cover image — but not the full body (which requires login).
 */
function buildArticlePreviewBlocks(article: TweetArticle): Block[] {
  const blocks: Block[] = [];
  if (article.preview_text) {
    blocks.push({ type: "paragraph", text: article.preview_text.trim() });
  }
  blocks.push({
    type: "note",
    text:
      "The full body of this X article is only visible to logged-in readers on x.com. " +
      "This PDF contains the article's title, cover image, and preview text.",
  });
  return blocks;
}

export async function extractXTweet(
  url: string,
): Promise<ExtractedArticle> {
  const parsed = parseXUrl(url);
  if (!parsed || parsed.kind !== "tweet") {
    throw new ExtractionError("Not a tweet URL.");
  }
  const tweet = await fetchTweetJson(parsed.id);

  // If the tweet itself links to an X article, render the article preview
  // as the primary content and the tweet as supporting context.
  if (tweet.article) {
    const article = tweet.article;
    const cover = article.cover_media?.media_info?.original_img_url;

    const blocks: Block[] = [];

    // Author info at the top
    if (tweet.user) {
      const name = tweet.user.name || "";
      const handle = tweet.user.screen_name ? `@${tweet.user.screen_name}` : "";
      blocks.push({
        type: "paragraph",
        text: `Published by ${name}${handle ? ` (${handle})` : ""}`,
      });
    }
    if (tweet.created_at) {
      blocks.push({
        type: "paragraph",
        text: new Date(tweet.created_at).toLocaleDateString("en-US", {
          year: "numeric",
          month: "long",
          day: "numeric",
        }),
      });
    }

    blocks.push({ type: "divider" });

    // Note: the cover image is rendered via `coverImageUrl` at the top of
    // the PDF (see pdf-generator.ts writeCoverImage). We deliberately do
    // NOT push it as a block here — otherwise it would be embedded twice.

    if (article.preview_text) {
      blocks.push({
        type: "quote",
        text: article.preview_text.trim(),
      });
    }

    blocks.push({
      type: "note",
      text:
        "The full body of this X article is only visible to logged-in readers on x.com. " +
        "This PDF contains the article's title, cover image, and preview text. " +
        "Open the original URL in a browser to read the complete article.",
    });

    blocks.push({ type: "divider" });

    // Also include the original tweet's media (if any) below the article preview
    const tweetBlocks = buildBlocksFromTweet(tweet).filter(
      (b) => b.type !== "paragraph" || b.text.trim().length > 0,
    );
    // Drop the leading "link to article" paragraph — we already rendered the
    // article preview above.
    const filtered = tweetBlocks.filter((b, idx) => {
      if (idx === 0 && b.type === "paragraph" && b.text.trim() === "") {
        return false;
      }
      return true;
    });
    if (filtered.length) {
      blocks.push({ type: "heading", level: 2, text: "Original post" });
      blocks.push(...filtered);
    }

    return {
      source: "x",
      sourceUrl: url,
      title: article.title || "Untitled X Article",
      subtitle: undefined,
      author: tweet.user?.name,
      authorHandle: tweet.user?.screen_name,
      publishedAt: tweet.created_at,
      coverImageUrl: cover,
      blocks,
      warning:
        "X article body requires authentication; only the preview is included.",
    };
  }

  // --- Plain tweet (no linked article) ---------------------------------
  const blocks = buildBlocksFromTweet(tweet);
  const user = tweet.user;
  const author = user?.name || (parsed.handle ? `@${parsed.handle}` : undefined);

  // Use tweet text as the title (truncated) if no media, else generic.
  const fullText = expandUrls(tweet.full_text || tweet.text || "", tweet.entities?.urls ?? []);
  const title = fullText
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  const finalTitle = title || `Tweet by @${user?.screen_name ?? parsed.handle ?? "user"}`;

  // First image as cover
  const firstImage = (tweet.extended_entities?.media ?? tweet.entities?.media ?? [])
    .find((m) => m.media_url_https);

  return {
    source: "x",
    sourceUrl: url,
    title: finalTitle + (fullText.length > 120 ? "…" : ""),
    author,
    authorHandle: user?.screen_name || parsed.handle,
    publishedAt: tweet.created_at,
    coverImageUrl: firstImage?.media_url_https,
    blocks,
  };
}

/**
 * Handle a direct X article URL (e.g. https://x.com/i/article/123).
 *
 * The article body requires login, but we can try a couple of public
 * lookup strategies to at least recover the title / cover / preview:
 *   1. The article URL itself doesn't work with the syndication API.
 *   2. We can't search for the linking tweet without auth either.
 *
 * So the honest thing to do is explain the limitation and ask the user
 * to paste the URL of the *tweet* that links to the article (which we
 * CAN extract — see `extractXTweet`).
 */
export async function extractXArticle(
  url: string,
  parsed: ParsedXUrl,
): Promise<ExtractedArticle> {
  // Try the syndication API anyway — sometimes Twitter aliases article IDs
  // into tweet IDs for the cover tweet.
  try {
    const tweet = await fetchTweetJson(parsed.id);
    if (tweet.article) {
      // Found via the article's seed tweet directly.
      return extractXTweet(
        `https://x.com/${tweet.user?.screen_name ?? "i"}/status/${tweet.id_str}`,
      );
    }
  } catch {
    /* fall through */
  }

  throw new ExtractionError(
    "Direct X article URLs (x.com/i/article/...) require Twitter authentication to fetch the full body. " +
      "Please paste the URL of the tweet that links to the article — that tweet contains the article's " +
      "title, cover image, and preview text, which we CAN extract.",
  );
}

export async function extractX(url: string): Promise<ExtractedArticle> {
  const parsed = parseXUrl(url);
  if (!parsed) {
    throw new ExtractionError(
      "Could not parse X/Twitter URL. Expected a /status/{id} or /i/article/{id} URL.",
    );
  }
  if (parsed.kind === "article") {
    return extractXArticle(url, parsed);
  }
  return extractXTweet(url);
}
