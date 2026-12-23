import type { ExtractedArticle } from "./types";
import { ExtractionError } from "./types";
import {
  extractSubstack,
  looksLikeSubstack,
  parseSubstackUrl,
} from "./substack";
import { extractX, parseXUrl } from "./twitter";

/**
 * Detect the source platform from the URL and route to the correct
 * extractor. Detection is purely URL-based so we don't waste a network
 * round-trip on the wrong platform.
 */
export async function extractArticle(rawUrl: string): Promise<ExtractedArticle> {
  const pasted = rawUrl.trim();
  if (!pasted) throw new ExtractionError("Please provide a URL.");

  let parsed: URL;
  try {
    parsed = new URL(pasted);
  } catch {
    // Try prepending https:// if the user pasted a bare domain
    try {
      parsed = new URL(`https://${pasted}`);
    } catch {
      throw new ExtractionError("That doesn't look like a valid URL.");
    }
  }
  // Everything below uses the completed link, so "x.com/…" works like "https://x.com/…".
  const url = parsed.href;

  const host = parsed.hostname.replace(/^www\./, "");

  // Twitter / X
  if (host === "x.com" || host === "twitter.com" || host === "mobile.twitter.com") {
    if (!parseXUrl(url)) {
      throw new ExtractionError(
        "Please link directly to a tweet or article: x.com/{user}/status/{id} or x.com/i/article/{id}",
      );
    }
    return extractX(url);
  }

  // Substack — *.substack.com, substack.com itself, open.substack.com
  // share links, or custom domains with /p/* paths.
  if (host.endsWith(".substack.com") || host === "substack.com") {
    const subParsed = parseSubstackUrl(url);
    if (subParsed.kind === "invalid") {
      throw new ExtractionError(
        "Please link to a specific Substack post. Accepted formats: " +
          "https://example.substack.com/p/slug, https://substack.com/@handle/p-12345, " +
          "https://substack.com/home/post/p-12345, " +
          "or https://open.substack.com/pub/name/p/slug.",
      );
    }
    return extractSubstack(url);
  }

  // Custom-domain Substack — sniff the HTML
  if (looksLikeSubstack(parsed)) {
    return extractSubstack(url);
  }

  throw new ExtractionError(
    `Unsupported source: ${host}. This tool currently supports Substack and X (Twitter).`,
  );
}

export type { ExtractedArticle } from "./types";
export { ExtractionError } from "./types";
