import * as cheerio from "cheerio";
import type {
  Block,
  ExtractedArticle,
  InlineRun,
  ListItem,
  TableCell,
  TableRow,
} from "./types";
import { ExtractionError } from "./types";

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/**
 * Determine whether a URL points at a Substack article.
 *
 * Accepted shapes:
 *   https://example.substack.com/p/{slug}
 *   https://www.lennysnewsletter.com/p/{slug}    (custom domain)
 *   https://substack.com/@handle/p-{id}          (Substack-network profile URL)
 *
 * The `@handle/p-{id}` form is what users see when they copy a link from
 * Substack's discover feed. The `{id}` is a numeric post ID that we can
 * plug straight into Substack's public `/api/v1/posts/by-id/{id}` endpoint,
 * which returns the full body HTML — no scraping required.
 */
export function looksLikeSubstack(url: URL): boolean {
  const host = url.hostname;
  if (host.endsWith(".substack.com")) return true;
  if (host === "substack.com" && url.pathname.startsWith("/@")) return true;
  if (url.pathname.startsWith("/p/")) return true;
  return false;
}

/**
 * Parse a Substack URL into one of three shapes:
 *   - `{ kind: "api", postId }`    — substack.com/@handle/p-{id}
 *   - `{ kind: "page", url }`      — any other URL we'll fetch as HTML
 *   - `{ kind: "invalid" }`        — not a Substack article URL
 */
export function parseSubstackUrl(
  rawUrl: string,
): { kind: "api"; postId: string } | { kind: "page"; url: string } | { kind: "invalid" } {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return { kind: "invalid" };
  }

  // substack.com/@handle/p-{id}
  const profileMatch = u.pathname.match(/^\/@[^/]+\/p-(\d+)$/);
  if (
    (u.hostname === "substack.com" || u.hostname === "www.substack.com") &&
    profileMatch
  ) {
    return { kind: "api", postId: profileMatch[1] };
  }

  // *.substack.com/p/{slug} OR custom-domain /p/{slug}
  if (u.pathname.startsWith("/p/")) {
    return { kind: "page", url: rawUrl };
  }

  // *.substack.com root or section pages aren't articles
  if (u.hostname.endsWith(".substack.com") && !u.pathname.startsWith("/p/")) {
    return { kind: "invalid" };
  }

  return { kind: "invalid" };
}

export async function fetchSubstackHtml(url: string): Promise<string> {
  let res: Response;
  try {
    res = await fetch(url, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "en-US,en;q=0.9",
      },
      redirect: "follow",
    });
  } catch (err) {
    throw new ExtractionError(
      `Could not reach Substack URL: ${(err as Error).message}`,
      err,
    );
  }
  if (!res.ok) {
    throw new ExtractionError(
      `Substack returned HTTP ${res.status} for ${url}`,
    );
  }
  const html = await res.text();
  // If the page is actually a Substack page, the HTML will contain
  // either `substackcdn.com` or `available-content` or `body markup`.
  if (
    !html.includes("substackcdn.com") &&
    !html.includes("available-content") &&
    !html.includes('class="body markup"')
  ) {
    throw new ExtractionError(
      "URL does not appear to be a Substack article page.",
    );
  }
  return html;
}

/**
 * Walk the article body and convert each top-level child element into
 * a `Block`. We try to preserve reading order — Substack renders the
 * body as a flat list of <p>, <h2>, <h3>, <h4>, <blockquote>, <ul>, <ol>,
 * <table>, <pre>, captioned-image containers, and embedded tweets.
 *
 * Lists can nest arbitrarily deep — Substack allows <ul> inside <li>
 * inside <ul>, etc. We recursively parse them into `ListItem` trees
 * where each item has an optional `children` array. Without this
 * recursion, sub-bullets get flattened into the parent item's text
 * via cheerio's `.text()`, which is the bug the user reported.
 */
function bodyToBlocks($: cheerio.CheerioAPI, body: cheerio.Cheerio<any>): Block[] {
  const blocks: Block[] = [];

  /**
   * Render an embedded tweet. Substack wraps these in a div with
   * `data-component-name="Twitter2ToDOM"` and a `data-attrs` attribute
   * that holds the full tweet as entity-encoded JSON. Parsing that JSON
   * gives us a much cleaner extraction than walking the rendered DOM
   * (which mashes the author name, handle, text, and engagement metrics
   * into one run-on string).
   */
  const pushTweetBlock = (node: cheerio.Cheerio<any>) => {
    const attrsRaw = node.attr("data-attrs") || node.find("[data-attrs]").first().attr("data-attrs");
    if (!attrsRaw) return false;
    try {
      const json = JSON.parse(decodeEntities(attrsRaw));
      const lines: string[] = [];
      const name = json.name || "";
      const handle = json.username ? `@${json.username}` : "";
      if (name || handle) {
        lines.push(`${name}${handle ? ` (${handle})` : ""}`);
      }
      if (json.date) {
        try {
          const d = new Date(json.date);
          if (!isNaN(d.getTime())) {
            lines.push(
              d.toLocaleString("en-US", {
                year: "numeric",
                month: "short",
                day: "numeric",
                hour: "numeric",
                minute: "2-digit",
              }),
            );
          }
        } catch {
          /* ignore */
        }
      }
      if (json.full_text) {
        lines.push(json.full_text.trim());
      }
      if (json.quoted_tweet) {
        const q = json.quoted_tweet;
        const qName = q.name || "";
        const qHandle = q.username ? `@${q.username}` : "";
        lines.push("");
        lines.push(
          `Quoting ${qName}${qHandle ? ` (${qHandle})` : ""}:\n${(q.full_text || "").trim()}`,
        );
      }
      // Engagement metrics — keep them subtle
      const metrics: string[] = [];
      if (typeof json.reply_count === "number") metrics.push(`${json.reply_count} replies`);
      if (typeof json.retweet_count === "number") metrics.push(`${json.retweet_count} reposts`);
      if (typeof json.like_count === "number") metrics.push(`${json.like_count} likes`);
      if (typeof json.impression_count === "number") {
        metrics.push(`${(json.impression_count / 1000).toFixed(0)}K views`);
      }
      if (metrics.length) lines.push(metrics.join(" · "));
      if (lines.length) {
        blocks.push({ type: "quote", text: lines.join("\n") });
      }
      // Photos attached to the tweet
      if (Array.isArray(json.photos)) {
        for (const photo of json.photos) {
          const url = photo.url || photo.media_url_https;
          if (url) {
            blocks.push({
              type: "image",
              url,
              caption: photo.alt_text || undefined,
            });
          }
        }
      }
      return true;
    } catch {
      return false;
    }
  };

  body.children().each((_, el) => {
    const node = $(el);
    const tag = node.get(0)?.tagName?.toLowerCase() ?? "";

    // Embedded tweet — must check BEFORE the generic image / div handling
    // because the tweet container has many child images (avatars, etc.).
    if (
      node.attr("data-component-name") === "Twitter2ToDOM" ||
      node.find('[data-component-name="Twitter2ToDOM"]').length
    ) {
      if (pushTweetBlock(node)) return;
    }

    // Captioned image container — Substack wraps images in:
    // <div class="captioned-image-container">
    //   <figure>
    //     <a href="..."><img ...></a>
    //     <figcaption>caption</figcaption>
    //   </figure>
    // </div>
    if (node.hasClass("captioned-image-container") || tag === "figure") {
      const img = node.find("img").first();
      const src = img.attr("src") || img.attr("data-src");
      const caption = node.find("figcaption").first().text().trim();
      const alt = img.attr("alt")?.trim();
      if (src) {
        blocks.push({
          type: "image",
          url: src,
          caption: caption || undefined,
          alt: alt || undefined,
        });
      }
      return;
    }

    // Inline image not wrapped in a container
    if (tag === "img") {
      const src = node.attr("src") || node.attr("data-src");
      if (src) {
        blocks.push({ type: "image", url: src, alt: node.attr("alt") });
      }
      return;
    }

    if (tag === "h1" || tag === "h2" || tag === "h3" || tag === "h4") {
      const runs = parseInlineRuns($, node);
      const text = runsText(runs);
      if (text) {
        const level = (tag === "h1" ? 1 : tag === "h2" ? 2 : tag === "h3" ? 3 : 4) as 1 | 2 | 3 | 4;
        blocks.push({ type: "heading", level, text, runs });
      }
      return;
    }

    if (tag === "blockquote" || node.hasClass("blockquote")) {
      const runs = parseInlineRuns($, node);
      const text = runsText(runs) || cleanText(node);
      if (text) blocks.push({ type: "quote", text, runs: runs.length ? runs : undefined });
      return;
    }

    if (tag === "ul" || tag === "ol") {
      const items = parseListItems($, node, tag === "ol");
      if (items.length) {
        blocks.push({ type: "list", ordered: tag === "ol", items });
      }
      return;
    }

    if (tag === "table") {
      const table = parseTable($, node);
      if (table.rows.length) {
        blocks.push(table);
      }
      return;
    }

    if (tag === "pre") {
      const text = node.text();
      if (text.trim()) blocks.push({ type: "code", text });
      return;
    }

    if (tag === "hr") {
      blocks.push({ type: "divider" });
      return;
    }

    if (tag === "p") {
      // A <p> may contain an <img> instead of text
      const img = node.find("img").first();
      if (img.length) {
        const src = img.attr("src") || img.attr("data-src");
        if (src) {
          blocks.push({ type: "image", url: src, alt: img.attr("alt") });
          return;
        }
      }
      const runs = parseInlineRuns($, node);
      const text = runsText(runs) || cleanText(node);
      if (text) blocks.push({ type: "paragraph", text, runs: runs.length ? runs : undefined });
      return;
    }

    // Fallback for other block-level containers (div, section, etc.)
    // Walk into them so we don't lose content.
    const runs = parseInlineRuns($, node);
    const text = runsText(runs) || cleanText(node);
    if (text) {
      blocks.push({ type: "paragraph", text, runs: runs.length ? runs : undefined });
    }
  });

  return blocks;
}

/**
 * Parse a <ul> or <ol> element into a `ListItem[]` tree. Each <li> is
 * converted into a `ListItem` with:
 *   - `text`: the plain-text content of the <li> EXCLUDING any nested
 *     <ul>/<ol> (so sub-bullets don't get flattened into the parent)
 *   - `runs`: structured inline runs (bold, italic, superscript, links)
 *     extracted from the immediate content
 *   - `children`: the parsed `ListItem[]` of any nested <ul>/<ol> inside
 *     this <li>
 *
 * This recursion is the fix for the "messy bullets" bug — without it,
 * cheerio's `.text()` mashes a multi-level list into a single flat
 * string per top-level <li>.
 */
function parseListItems(
  $: cheerio.CheerioAPI,
  listNode: cheerio.Cheerio<any>,
  ordered: boolean,
): ListItem[] {
  const items: ListItem[] = [];

  // Direct children <li> only — `find("li")` would include nested <li>
  // too, which would double-count them.
  listNode.children("li").each((_, liEl) => {
    const li = $(liEl);

    // Find any nested lists inside this <li>
    const nestedLists = li.children("ul,ol");

    // Clone the <li>, remove the nested lists, then parse the remaining
    // content as inline runs. This is the cleanest way to get the
    // immediate text of the <li> without mashing in the sub-items.
    const liClone = $(`<div>${li.html() || ""}</div>`);
    liClone.find("ul,ol").remove();

    const runs = parseInlineRuns($, liClone);
    // `parseInlineRuns` already trims leading/trailing whitespace-only
    // runs (which `parseInlineRuns` itself adds around block-level tags
    // like the `<p>` Substack wraps bullet text in). The earlier bug
    // — "the way some sentences newline within a bullet point is
    // messed up" — was caused by these boundary `\n` runs rendering as
    // stray blank lines below each bullet; trimming at parse time fixes
    // every caller (list items, paragraphs, blockquotes, table cells).
    const text = runsText(runs).trim();

    // Recurse into each nested list
    const children: ListItem[] = [];
    nestedLists.each((_, nestedEl) => {
      const nested = $(nestedEl);
      const nestedTag = nested.get(0)?.tagName?.toLowerCase() ?? "ul";
      const subItems = parseListItems($, nested, nestedTag === "ol");
      if (subItems.length) children.push(...subItems);
    });

    if (text || children.length) {
      items.push({
        text,
        runs: runs.length ? runs : undefined,
        children: children.length ? children : undefined,
      });
    }
  });

  return items;
}

/**
 * Trim leading and trailing whitespace-only runs from an InlineRun array,
 * and trim leading/trailing whitespace from the first/last non-whitespace
 * run's text. Returns a new array (does not mutate the input).
 *
 * This is the structured-runs equivalent of `String.prototype.trim()` —
 * the existing code only trimmed the joined text string, leaving the
 * underlying runs array polluted with leading/trailing `\n` runs that
 * would render as extra blank lines in the PDF.
 */
function trimRuns(runs: InlineRun[]): InlineRun[] {
  const out = runs.slice();
  // Strip leading whitespace-only runs + leading whitespace on first run
  while (out.length && out[0].text.trim() === "") {
    out.shift();
  }
  if (out.length) {
    const first = out[0];
    out[0] = { ...first, text: first.text.replace(/^\s+/, "") };
  }
  // Strip trailing whitespace-only runs + trailing whitespace on last run
  while (out.length && out[out.length - 1].text.trim() === "") {
    out.pop();
  }
  if (out.length) {
    const last = out[out.length - 1];
    out[out.length - 1] = { ...last, text: last.text.replace(/\s+$/, "") };
  }
  return out;
}

/**
 * Parse a <table> into a structured `table` Block. We treat the first
 * <tr> (or all rows inside <thead>) as header rows. Substack tables are
 * simple — they're used for protocol matrices, dosage tables, and
 * comparison tables.
 */
function parseTable(
  $: cheerio.CheerioAPI,
  tableNode: cheerio.Cheerio<any>,
): { type: "table"; rows: TableRow[]; caption?: string } {
  const rows: TableRow[] = [];

  // Optional caption — Substack tables don't usually have <caption>
  // but we look for it anyway.
  const caption = tableNode.find("caption").first().text().trim() || undefined;

  // Header cells from <thead>
  let headerCellsSeen = false;
  tableNode.find("thead tr").each((_, tr) => {
    const cells: TableCell[] = [];
    $(tr)
      .find("th,td")
      .each((_, cell) => {
        const runs = parseInlineRuns($, $(cell));
        const text = runsText(runs).trim();
        if (text) {
          cells.push({ text, runs: runs.length ? runs : undefined, header: true });
        }
      });
    if (cells.length) {
      rows.push({ cells });
      headerCellsSeen = true;
    }
  });

  // Body rows from <tbody> (or direct <tr> if no thead)
  const bodyRows = tableNode.find("tbody tr");
  const tbodyOrDirect = bodyRows.length ? bodyRows : tableNode.children("tr").add(tableNode.find("tr"));
  tbodyOrDirect.each((_, tr) => {
    // Skip rows we already processed as thead
    if ($(tr).parent().prop("tagName")?.toLowerCase() === "thead") return;
    const cells: TableCell[] = [];
    $(tr)
      .find("th,td")
      .each((_, cell) => {
        const cellNode = $(cell);
        const isHeader = cellNode.get(0)?.tagName?.toLowerCase() === "th";
        const runs = parseInlineRuns($, cellNode);
        const text = runsText(runs).trim();
        if (text) {
          cells.push({
            text,
            runs: runs.length ? runs : undefined,
            header: isHeader || undefined,
          });
        }
      });
    if (cells.length) rows.push({ cells });
  });

  // If we still didn't find header cells but the first row looks like one
  // (all bold), mark it as header.
  if (!headerCellsSeen && rows.length >= 1) {
    const first = rows[0];
    const allBold = first.cells.every(
      (c) => c.runs?.length && c.runs.every((r) => r.bold || r.text.trim() === ""),
    );
    if (allBold) {
      first.cells = first.cells.map((c) => ({ ...c, header: true }));
    }
  }

  return { type: "table", rows, caption };
}

/**
 * Parse inline HTML content into a structured `InlineRun[]`. Walks the
 * DOM tree recursively, emitting one run per text node with the styling
 * inherited from its ancestor tags.
 *
 * Recognized inline tags:
 *   <strong>, <b>          → bold
 *   <em>, <i>              → italic
 *   <sup>                  → superscript (used for footnote refs like [108])
 *   <a href="...">         → link (text becomes a clickable link)
 *   <br>                   → newline (preserved as a text run with "\n")
 *
 * Unknown tags are unwrapped — their text content is preserved but no
 * styling is applied.
 *
 * The result is consumed by `writeParagraph` / `writeList` / etc. in
 * the PDF generator, which switches fonts between runs to render mixed
 * styling inline.
 */
function parseInlineRuns($: cheerio.CheerioAPI, node: cheerio.Cheerio<any>): InlineRun[] {
  const runs: InlineRun[] = [];

  /**
   * Recursive DOM walker. The `opts` bag carries the styling inherited
   * from ancestor tags. When we hit a text node, we IMMEDIATELY push
   * a run with the current opts — this is critical, because if we
   * buffered the text instead, we'd lose track of which styling was
   * active when each character was emitted.
   *
   * (That was the bug that caused bold lead-ins like "Magnesium citrate"
   * in <p><strong>Magnesium citrate</strong> is well absorbed...</p>
   * to render as plain text: the buffer accumulated both styled and
   * unstyled text into a single plain run.)
   */
  const walk = (
    n: cheerio.Cheerio<any>,
    opts: { bold?: boolean; italic?: boolean; superscript?: boolean; link?: string },
  ) => {
    n.contents().each((_, child) => {
      if (child.type === "text") {
        const txt = child.data || "";
        if (txt) {
          runs.push({
            text: txt,
            bold: opts.bold,
            italic: opts.italic,
            superscript: opts.superscript,
            link: opts.link,
          });
        }
        return;
      }
      if (child.type !== "tag") return;

      const $child = $(child);
      const tag = child.name?.toLowerCase() ?? "";

      if (tag === "br") {
        // Preserve line break as a text run with current styling so
        // adjacent text on the next line inherits the right font.
        runs.push({ text: "\n", ...opts });
        return;
      }

      // Block-level tags inside inline content (e.g., a <p> inside a <li>)
      // should be rendered as separate text with newline boundaries.
      const blockTags = ["p", "div", "li", "h1", "h2", "h3", "h4", "h5", "h6"];
      if (blockTags.includes(tag)) {
        // Ensure we have a newline before the block content.
        if (runs.length && !runs[runs.length - 1].text.endsWith("\n")) {
          runs.push({ text: "\n", ...opts });
        }
        walk($child, opts);
        // Ensure we have a newline after the block content.
        if (runs.length && !runs[runs.length - 1].text.endsWith("\n")) {
          runs.push({ text: "\n", ...opts });
        }
        return;
      }

      const childOpts = { ...opts };
      if (tag === "strong" || tag === "b") childOpts.bold = true;
      if (tag === "em" || tag === "i") childOpts.italic = true;
      if (tag === "sup") childOpts.superscript = true;
      if (tag === "a") {
        const href = $child.attr("href");
        if (href) childOpts.link = href;
      }
      walk($child, childOpts);
    });
  };

  walk(node, {});

  // Post-process: merge adjacent runs with identical styling and drop
  // empty runs. This keeps the run array small and avoids PDF generator
  // font switches for every text node.
  const merged = mergeRuns(runs);
  // Trim leading/trailing whitespace-only runs. parseInlineRuns adds
  // `\n` runs around block-level tags (e.g. when a `<blockquote>` wraps
  // its content in `<p>` tags, or a `<td>` contains a `<p>`). Without
  // trimming, those boundary newlines render as stray blank lines at
  // the start/end of the rendered block in the PDF. Trimming the joined
  // text alone isn't enough — the runs themselves need to be clean so
  // the PDF generator's renderRuns() doesn't draw blank lines.
  return trimRuns(merged);
}

/** Concatenate all run texts into a single string. */
function runsText(runs: InlineRun[]): string {
  return runs.map((r) => r.text).join("");
}

/** Merge adjacent runs with identical styling into one run. */
function mergeRuns(runs: InlineRun[]): InlineRun[] {
  const out: InlineRun[] = [];
  for (const r of runs) {
    const last = out[out.length - 1];
    if (
      last &&
      !!last.bold === !!r.bold &&
      !!last.italic === !!r.italic &&
      !!last.superscript === !!r.superscript &&
      last.link === r.link
    ) {
      last.text += r.text;
    } else {
      out.push({ ...r });
    }
  }
  // Drop empty runs
  return out.filter((r) => r.text.length > 0);
}

/**
 * Extract readable text from an element while preserving word boundaries
 * between inline children. Cheerio's default `.text()` concatenates child
 * text without separators, which is why we see things like
 * "Thariq@trq212" instead of "Thariq @trq212". We work around this by
 * inserting a space before each block-level boundary.
 */
function cleanText(node: cheerio.Cheerio<any>): string {
  // Replace <br> with newlines, then take text
  const $ = node.constructor; // cheerio Cheerio constructor (bound)
  // Quick hack: serialize to HTML, replace <br> and block boundaries
  // with newlines, strip tags, decode entities.
  const html = node.html() || node.text() || "";
  if (!html) return "";
  // If html() returned text (no tags), just return it
  if (!html.includes("<")) return decodeEntities(html).trim();
  // Replace block-level boundaries with newlines
  const blockTags = [
    "br", "p", "div", "li", "h1", "h2", "h3", "h4", "h5", "h6",
    "blockquote", "ul", "ol", "tr", "td", "th",
  ];
  let out = html;
  for (const t of blockTags) {
    out = out.replace(new RegExp(`</?${t}[^>]*>`, "gi"), "\n");
  }
  // Strip remaining tags
  out = out.replace(/<[^>]+>/g, "");
  // Decode entities
  out = decodeEntities(out);
  // Collapse runs of whitespace within a line, preserve newlines
  out = out
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");
  return out.trim();
}

function decodeEntities(s: string): string {
  // cheerio `.text()` already decodes entities, but meta tag attributes
  // come through `.attr()` and may still contain `&quot;` etc.
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ");
}

/**
 * Shape of the Substack `/api/v1/posts/by-id/{id}` response. We only
 * declare the fields we actually read — the real payload has ~70 fields.
 */
interface SubstackPostApiResponse {
  post?: {
    id?: number;
    title?: string;
    subtitle?: string;
    slug?: string;
    canonical_url?: string;
    post_date?: string;
    body_html?: string;
    cover_image?: string | null;
    description?: string;
    publishedBylines?: Array<{
      name?: string;
      handle?: string;
      photo_url?: string;
    }>;
  };
  publication?: {
    name?: string;
    handle?: string;
  };
}

/**
 * Fetch a Substack post by its numeric post ID via Substack's public
 * `posts/by-id` endpoint. This is the most reliable extraction path
 * because:
 *   - it returns the full body HTML as a single string (no client-side
 *     rendering required — the network profile URL `substack.com/@handle/p-{id}`
 *     renders body content via React on the client, so the initial HTML
 *     doesn't contain it);
 *   - it includes structured `publishedBylines` (author name + handle)
 *     so we don't have to sniff meta tags;
 *   - it includes the canonical URL, cover image URL, post date, and
 *     subtitle as discrete JSON fields.
 *
 * Used for `substack.com/@handle/p-{id}` URLs and as a fallback for any
 * HTML extraction that returns an empty body (e.g. the post page changed
 * its DOM structure).
 */
async function extractSubstackByApi(
  postId: string,
  originalUrl: string,
): Promise<ExtractedArticle> {
  const apiUrl = `https://substack.com/api/v1/posts/by-id/${postId}`;
  let res: Response;
  try {
    res = await fetch(apiUrl, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "application/json",
      },
      redirect: "follow",
    });
  } catch (err) {
    throw new ExtractionError(
      `Could not reach Substack API: ${(err as Error).message}`,
      err,
    );
  }

  if (res.status === 404) {
    throw new ExtractionError(
      `Substack post ${postId} was not found (HTTP 404). The post may be deleted or members-only.`,
    );
  }
  if (!res.ok) {
    throw new ExtractionError(
      `Substack API returned HTTP ${res.status} for post ${postId}.`,
    );
  }

  let data: SubstackPostApiResponse;
  try {
    data = (await res.json()) as SubstackPostApiResponse;
  } catch (err) {
    throw new ExtractionError(
      "Substack API returned malformed JSON.",
      err,
    );
  }

  const post = data.post;
  if (!post || !post.title) {
    throw new ExtractionError(
      "Substack API response did not include a post title.",
    );
  }

  // Parse the body HTML with cheerio so we can reuse `bodyToBlocks`.
  const bodyHtml = post.body_html || "";
  if (!bodyHtml.trim()) {
    throw new ExtractionError(
      "Substack API returned an empty body. The post may be paywalled or unpublished.",
    );
  }

  // Wrap the body HTML in a container so `body.children()` walks
  // top-level elements. Substack's body_html is a flat sequence of
  // <p>, <h2>, <div class="captioned-image-container">, etc.
  const $ = cheerio.load(`<div id="root">${bodyHtml}</div>`);
  const body = $("#root");
  const blocks = bodyToBlocks($, body);

  // Author info
  const byline = post.publishedBylines?.[0];
  const author = byline?.name;
  const authorHandle = byline?.handle;

  // Filter avatar/icon images that slipped through as blocks
  const filteredBlocks = blocks.filter((b) => {
    if (b.type !== "image") return true;
    if (!b.url) return false;
    const u = b.url.toLowerCase();
    if (u.includes("avatar") || u.includes("icon")) return false;
    if (u.includes("_40x40") || u.includes("_80x80") || u.includes("_20x20")) {
      return false;
    }
    if (u.includes("/img/avatars/")) return false;
    if (u.includes("substack.com/img/email/")) return false;
    return true;
  });

  return {
    source: "substack",
    sourceUrl: originalUrl,
    title: decodeEntities(post.title),
    subtitle: post.subtitle ? decodeEntities(post.subtitle) : undefined,
    author: author ? decodeEntities(author) : undefined,
    authorHandle,
    publishedAt: post.post_date,
    coverImageUrl: post.cover_image || undefined,
    blocks: filteredBlocks,
  };
}

export async function extractSubstack(
  url: string,
): Promise<ExtractedArticle> {
  const parsed = parseSubstackUrl(url);
  if (parsed.kind === "invalid") {
    throw new ExtractionError(
      "That doesn't look like a Substack article URL. Expected a URL like https://example.substack.com/p/slug or https://substack.com/@handle/p-12345.",
    );
  }

  // Profile-style URLs (substack.com/@handle/p-{id}) MUST go through the
  // API — the HTML page is client-rendered and the body is not in the
  // initial response.
  if (parsed.kind === "api") {
    return extractSubstackByApi(parsed.postId, url);
  }

  // For canonical /p/{slug} URLs, try the HTML scrape first (it works
  // for most publications). If the body comes back empty (e.g. the page
  // changed structure or content is loaded via JS), we fall back to the
  // API by looking up the post ID from the page's metadata.
  try {
    return await extractSubstackFromHtml(url);
  } catch (err) {
    // Try to recover via the API. We need the post ID — Substack embeds
    // it in the page as a JSON blob or as a `data-post-id` attribute.
    const postId = await tryLookupPostId(url);
    if (postId) {
      return extractSubstackByApi(postId, url);
    }
    throw err;
  }
}

/**
 * Look up a Substack post ID from a /p/{slug} URL. We try:
 *   1. Fetching the HTML page and scraping for `data-post-id` or
 *      `"id":<number>` in embedded JSON.
 *   2. The legacy `?post_id=` query parameter (rarely used).
 *
 * Returns null if we can't find it.
 */
async function tryLookupPostId(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": USER_AGENT },
      redirect: "follow",
    });
    if (!res.ok) return null;
    const html = await res.text();
    // Look for the post ID in the embedded JSON state
    const m =
      html.match(/"post_id"\s*:\s*"?(\d+)"?/) ||
      html.match(/data-post-id="(\d+)"/) ||
      html.match(/"id"\s*:\s*(\d{6,})/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

async function extractSubstackFromHtml(
  url: string,
): Promise<ExtractedArticle> {
  const html = await fetchSubstackHtml(url);
  const $ = cheerio.load(html);

  // --- Title -------------------------------------------------------------
  // Prefer og:title (already-decoded), fall back to <h1 class="post-title">
  let title =
    $('meta[property="og:title"]').attr("content")?.trim() ||
    $("h1.post-title").first().text().trim() ||
    $("h1").first().text().trim() ||
    $("title").first().text().trim();

  if (title) title = decodeEntities(title);
  if (!title) throw new ExtractionError("Could not find article title.");

  // --- Subtitle ----------------------------------------------------------
  const subtitle = $("h3.subtitle").first().text().trim() ||
    $('meta[property="og:description"]').attr("content")?.trim() ||
    undefined;

  // --- Author ------------------------------------------------------------
  const author =
    $('meta[name="author"]').attr("content")?.trim() ||
    $('meta[property="article:author"]').attr("content")?.trim() ||
    $(".author-name").first().text().trim() ||
    undefined;

  // Author handle = subdomain (e.g. `astralcodexten.substack.com` -> astralcodexten)
  let authorHandle: string | undefined;
  try {
    const u = new URL(url);
    if (u.hostname.endsWith(".substack.com")) {
      authorHandle = u.hostname.replace(/\.substack\.com$/, "");
    }
  } catch {
    /* ignore */
  }

  // --- Published date ----------------------------------------------------
  const publishedAt =
    $('meta[property="article:published_time"]').attr("content")?.trim() ||
    $('meta[name="published_at"]').attr("content")?.trim() ||
    $('meta[name="datePublished"]').attr("content")?.trim() ||
    $(".post-meta-date").first().attr("datetime")?.trim() ||
    undefined;

  // --- Body --------------------------------------------------------------
  // Substack's canonical body container is `<div class="body markup">`.
  // Older / custom themes may use `<div class="available-content">` or
  // `<div class="post-content">` — try them in order of specificity.
  const body =
    $("div.body.markup").first() ||
    $("div.available-content > div.body").first() ||
    $("div.available-content").first() ||
    $("div.post-content").first();

  if (!body.length || !body.text().trim()) {
    throw new ExtractionError(
      "Found the Substack page but could not locate the article body. The post may be paywalled or loaded via JavaScript.",
    );
  }

  const blocks = bodyToBlocks($, body);

  // --- Cover image -------------------------------------------------------
  let coverImageUrl: string | undefined;
  const ogImage = $('meta[property="og:image"]').attr("content")?.trim();
  if (ogImage) {
    coverImageUrl = ogImage;
  } else {
    // First image in the body that's not an avatar/icon
    body.find("img").each((_, img) => {
      const src = $(img).attr("src");
      if (
        src &&
        !src.includes("avatar") &&
        !src.includes("icon") &&
        !src.includes("_40x40") &&
        !src.includes("_80x80")
      ) {
        coverImageUrl = src;
        return false; // break
      }
    });
  }

  // Filter out avatar/icon images that slipped through as blocks
  const filteredBlocks = blocks.filter((b) => {
    if (b.type !== "image") return true;
    if (!b.url) return false;
    const u = b.url.toLowerCase();
    if (u.includes("avatar") || u.includes("icon")) return false;
    if (u.includes("_40x40") || u.includes("_80x80") || u.includes("_20x20")) {
      return false;
    }
    // Substack serves tiny social icons from these paths
    if (u.includes("/img/avatars/")) return false;
    if (u.includes("substack.com/img/email/")) return false;
    return true;
  });

  return {
    source: "substack",
    sourceUrl: url,
    title,
    subtitle,
    author: author ? decodeEntities(author) : undefined,
    authorHandle,
    publishedAt,
    coverImageUrl,
    blocks: filteredBlocks,
  };
}
