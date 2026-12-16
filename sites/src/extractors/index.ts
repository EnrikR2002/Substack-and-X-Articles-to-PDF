import { cleanHttps, substackHost } from "../remote";
import type { ExtractedArticle } from "./types";
import { ExtractionError } from "./types";
import {
  extractSubstack,
  parseSubstackUrl,
} from "./substack";
import { extractX, parseXUrl } from "./twitter";

/**
 * Detect the source platform from the URL and route to the correct
 * extractor. Detection is purely URL-based so we don't waste a network
 * round-trip on the wrong platform.
 */
export async function extractArticle(rawUrl: string): Promise<ExtractedArticle> {
  const url = rawUrl.trim();
  if (!url) throw new ExtractionError("Please provide a URL.");

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // Try prepending https:// if the user pasted a bare domain
    try {
      parsed = new URL(`https://${url}`);
    } catch {
      throw new ExtractionError("That doesn't look like a valid URL.");
    }
  }

  if (!cleanHttps(parsed)) throw new ExtractionError("Use an HTTPS link to a public Substack or X post.");
  parsed.hash = "";
  const normalized = parsed.href;
  const host = parsed.hostname.replace(/^www\./, "");

  // Twitter / X
  if (host === "x.com" || host === "twitter.com" || host === "mobile.twitter.com") {
    if (!parseXUrl(normalized)) {
      throw new ExtractionError(
        "Please link directly to a tweet or article: x.com/{user}/status/{id} or x.com/i/article/{id}",
      );
    }
    return extractX(normalized);
  }

  // Substack — *.substack.com, substack.com itself, open.substack.com
  // share links, or custom domains with /p/* paths.
  if (substackHost(host)) {
    const subParsed = parseSubstackUrl(normalized);
    if (subParsed.kind === "invalid") {
      throw new ExtractionError(
        "Please link to a specific Substack post. Accepted formats: " +
          "https://example.substack.com/p/slug, https://substack.com/@handle/p-12345, " +
          "https://substack.com/home/post/p-12345, " +
          "or https://open.substack.com/pub/name/p/slug.",
      );
    }
    return extractSubstack(normalized);
  }

  throw new ExtractionError(
    `Unsupported source: ${host}. Use the publication’s substack.com link, or a public X post.`,
  );
}

export type { ExtractedArticle } from "./types";
export { ExtractionError } from "./types";
