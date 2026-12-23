/**
 * Image fetching + normalisation for the PDF generator.
 *
 * pdfkit can only embed JPEG and PNG. Substack's CDN serves most images
 * as WebP (and occasionally GIF or AVIF), and X serves WebP too — so the
 * old generator silently replaced a large share of every article's
 * images with an "[Image could not be embedded]" box.
 *
 * Here we fetch once, sniff the real format, and hand anything pdfkit
 * can't read to sharp (already a dependency) for conversion. We also:
 *   - rasterise SVGs instead of skipping them
 *   - downscale anything wider than the PDF can show, which keeps output
 *     files small without any visible quality loss
 *   - report real intrinsic dimensions so the layout code never has to
 *     guess an aspect ratio
 *   - cache per conversion, because Substack often repeats the same
 *     image (cover + first body image, or a logo used as a divider)
 */

import sharp, { type Metadata } from "sharp";

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/** Max pixel width we ever embed. The A4 content column is ~483pt wide,
 *  so 1400px is a little over 200dpi — beyond what any screen or desktop
 *  printer resolves, and far cheaper than the 2000px+ originals. */
const MAX_PIXEL_WIDTH = 1400;

/** Above this, a photo is re-encoded as JPEG even if it arrived as a PNG.
 *  Substack screenshots are frequently multi-megabyte PNGs; re-encoding
 *  them typically cuts the finished PDF by more than half. */
const RECOMPRESS_ABOVE_BYTES = 350 * 1024;

/** Refuse anything larger than this to avoid blowing up memory on a
 *  mis-tagged video or a 100MP panorama. */
const MAX_BYTES = 25 * 1024 * 1024;

export interface PreparedImage {
  buffer: Buffer;
  width: number;
  height: number;
}

/**
 * Substack proxies images through a Cloudinary-style endpoint:
 *   https://substackcdn.com/image/fetch/$s_!ab1!,w_1456,c_limit,f_webp,.../https%3A%2F%2F...
 *
 * The trailing, URL-encoded segment is the original asset. If the proxy
 * fetch fails (signature expired, 403, transient CDN error) we retry
 * with that original — it's the same picture without the transform.
 */
export function unwrapCdnUrl(url: string): string | null {
  const marker = "/image/fetch/";
  const idx = url.indexOf(marker);
  if (idx === -1) return null;
  const rest = url.slice(idx + marker.length);
  const slash = rest.indexOf("/http");
  if (slash === -1) return null;
  const inner = rest.slice(slash + 1);
  try {
    const decoded = decodeURIComponent(inner);
    return /^https?:\/\//i.test(decoded) ? decoded : null;
  } catch {
    return /^https?:\/\//i.test(inner) ? inner : null;
  }
}

/** Resolve a possibly-relative image src against the article URL. */
export function absolutizeUrl(src: string, baseUrl: string): string | null {
  if (!src) return null;
  const trimmed = src.trim();
  if (trimmed.startsWith("data:")) return trimmed;
  try {
    return new URL(trimmed, baseUrl).toString();
  } catch {
    return null;
  }
}

async function fetchBytes(url: string, timeoutMs: number): Promise<Buffer | null> {
  // data: URIs are already the bytes — no network round-trip needed.
  if (url.startsWith("data:")) {
    const comma = url.indexOf(",");
    if (comma === -1) return null;
    const meta = url.slice(5, comma);
    const payload = url.slice(comma + 1);
    try {
      return meta.includes(";base64")
        ? Buffer.from(payload, "base64")
        : Buffer.from(decodeURIComponent(payload), "utf8");
    } catch {
      return null;
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "image/*,*/*;q=0.8" },
      redirect: "follow",
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const declared = Number(res.headers.get("content-length") || 0);
    if (declared > MAX_BYTES) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.byteLength > MAX_BYTES ? null : buf;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Convert whatever we downloaded into something pdfkit can embed, and
 * report its true pixel dimensions.
 *
 * JPEG/PNG pass through untouched unless they're oversized. Everything
 * else (WebP, GIF, AVIF, TIFF, SVG) becomes a PNG — or a JPEG when the
 * source has no alpha channel, since JPEG is far smaller for photos.
 */
async function normalize(buffer: Buffer): Promise<PreparedImage | null> {
  let meta: Metadata;
  try {
    meta = await sharp(buffer, { animated: false }).metadata();
  } catch {
    return null;
  }

  const srcW = meta.width ?? 0;
  const srcH = meta.height ?? 0;
  if (!srcW || !srcH) return null;

  const format = meta.format ?? "";
  const passthrough = format === "jpeg" || format === "png";
  const oversized = srcW > MAX_PIXEL_WIDTH;
  const bulky = !meta.hasAlpha && buffer.byteLength > RECOMPRESS_ABOVE_BYTES;

  if (passthrough && !oversized && !bulky) {
    return { buffer, width: srcW, height: srcH };
  }

  try {
    let pipeline = sharp(buffer, { animated: false });
    if (oversized) {
      pipeline = pipeline.resize({ width: MAX_PIXEL_WIDTH, withoutEnlargement: true });
    }
    // `hasAlpha` decides the output format: keeping transparency matters
    // for logos and diagrams; photos are much smaller as JPEG.
    const out = meta.hasAlpha
      ? await pipeline.png({ compressionLevel: 9 }).toBuffer({ resolveWithObject: true })
      : await pipeline.jpeg({ quality: 82, progressive: true }).toBuffer({ resolveWithObject: true });
    return { buffer: out.data, width: out.info.width, height: out.info.height };
  } catch {
    // Conversion failed but the bytes may still be a plain JPEG/PNG that
    // pdfkit can handle on its own.
    return passthrough ? { buffer, width: srcW, height: srcH } : null;
  }
}

/**
 * Cut a very tall image into horizontal bands.
 *
 * Substack posts often carry full-page infographics — this article has
 * several at 2400×8940. Scaled to fit one PDF page they end up a few
 * millimetres wide and completely unreadable, so instead we slice them
 * and give each band its own page at full column width.
 *
 * Bands overlap slightly so a line of text or a connector that falls on
 * a cut is still legible on one of the two pages.
 */
export async function sliceVertically(
  image: PreparedImage,
  count: number,
): Promise<PreparedImage[] | null> {
  if (count < 2) return null;
  const overlap = Math.round(image.height / count / 40); // ~2.5% of a band
  const band = Math.ceil(image.height / count);
  const out: PreparedImage[] = [];

  try {
    for (let i = 0; i < count; i++) {
      const top = Math.max(0, i * band - (i > 0 ? overlap : 0));
      const height = Math.min(band + (i > 0 ? overlap : 0), image.height - top);
      if (height <= 0) break;
      const result = await sharp(image.buffer)
        .extract({ left: 0, top, width: image.width, height })
        .jpeg({ quality: 85 })
        .toBuffer({ resolveWithObject: true });
      out.push({ buffer: result.data, width: result.info.width, height: result.info.height });
    }
  } catch {
    return null;
  }
  return out.length ? out : null;
}

/**
 * Per-conversion image loader. Create one per PDF so repeated URLs are
 * only downloaded and converted once.
 */
export function createImageLoader(timeoutMs = 20000) {
  const cache = new Map<string, Promise<PreparedImage | null>>();

  async function load(url: string): Promise<PreparedImage | null> {
    let bytes = await fetchBytes(url, timeoutMs);
    if (!bytes) {
      const original = unwrapCdnUrl(url);
      if (original && original !== url) bytes = await fetchBytes(original, timeoutMs);
    }
    if (!bytes) return null;
    return normalize(bytes);
  }

  return {
    get(url: string): Promise<PreparedImage | null> {
      const cached = cache.get(url);
      if (cached) return cached;
      const p = load(url).catch(() => null);
      cache.set(url, p);
      return p;
    },
    /** Number of distinct images requested — used for the PDF's stats. */
    get size() {
      return cache.size;
    },
  };
}

export type ImageLoader = ReturnType<typeof createImageLoader>;
