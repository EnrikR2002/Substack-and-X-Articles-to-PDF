import { sourceFetch, readJson, readText } from "../remote";
import * as cheerio from "cheerio/slim";
import type {
  Block,
  ExtractedArticle,
  InlineRun,
  ListItem,
  TableCell,
  TableRow,
} from "./types";
import { ExtractionError } from "./types";

type AnyNode = cheerio.Cheerio<never>;

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/* ------------------------------------------------------------------ */
/*  URL handling                                                       */
/* ------------------------------------------------------------------ */

/**
 * Does this URL look like a Substack article?
 *
 * Accepted shapes:
 *   https://example.substack.com/p/{slug}
 *   https://www.lennysnewsletter.com/p/{slug}    (custom domain)
 *   https://substack.com/@handle/p-{id}          (network profile URL)
 *   https://substack.com/home/post/p-{id}        (home-feed share URL)
 *   https://open.substack.com/pub/{pub}/p/{slug} (share URL)
 */
export function looksLikeSubstack(url: URL): boolean {
  const host = url.hostname;
  if (host.endsWith(".substack.com")) return true;
  if (host === "substack.com" && url.pathname.startsWith("/@")) return true;
  if (host === "substack.com" && url.pathname.startsWith("/home/post/p-")) return true;
  if (url.pathname.startsWith("/p/")) return true;
  return false;
}

export type ParsedSubstackUrl =
  | { kind: "api"; postId: string }
  | { kind: "page"; url: string }
  | { kind: "invalid" };

export function parseSubstackUrl(rawUrl: string): ParsedSubstackUrl {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return { kind: "invalid" };
  }

  const host = u.hostname.replace(/^www\./, "");

  // substack.com/@handle/p-{id} — the profile/share URL. The body is
  // client-rendered there, so it has to go through the JSON API.
  const profileMatch = u.pathname.match(/^\/@[^/]+\/p-(\d+)$/);
  if (host === "substack.com" && profileMatch) {
    return { kind: "api", postId: profileMatch[1] };
  }

  // substack.com/home/post/p-{id} — the home-feed share URL (the "Share"
  // button on substack.com/home copies this). Like the profile URL it is
  // client-rendered, so it goes through the JSON API too.
  const homeMatch = u.pathname.match(/^\/home\/post\/p-(\d+)/);
  if (host === "substack.com" && homeMatch) {
    return { kind: "api", postId: homeMatch[1] };
  }

  // open.substack.com/pub/{publication}/p/{slug} — the "share" URL that
  // Substack's own share button produces. Rewrite it to the canonical
  // publication URL, which serves the article as static HTML.
  const openMatch = u.pathname.match(/^\/pub\/([a-z0-9-]+)\/p\/([^/]+)/);
  if (host === "open.substack.com" && openMatch) {
    return { kind: "page", url: `https://${openMatch[1]}.substack.com/p/${openMatch[2]}` };
  }

  if (u.pathname.startsWith("/p/")) return { kind: "page", url: rawUrl };

  if (host.endsWith(".substack.com")) return { kind: "invalid" };

  return { kind: "invalid" };
}

/** Resolve a possibly-relative href against the article URL. */
function absolutize(href: string | undefined, baseUrl: string): string | undefined {
  if (!href) return undefined;
  const trimmed = href.trim();
  if (!trimmed) return undefined;
  // In-page anchors (footnote jumps, heading links) can't be followed in
  // a standalone PDF — keep the text, drop the link.
  if (trimmed.startsWith("#")) return undefined;
  if (/^(javascript|data):/i.test(trimmed)) return undefined;
  try {
    const url = new URL(trimmed, baseUrl);
    return ["http:", "https:"].includes(url.protocol) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/* ------------------------------------------------------------------ */
/*  Fetching                                                           */
/* ------------------------------------------------------------------ */

export async function fetchSubstackHtml(url: string): Promise<string> {
  let res: Response;
  try {
    res = await sourceFetch(url, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "en-US,en;q=0.9",
      },
      redirect: "follow",
    });
  } catch (err) {
    throw new ExtractionError(
      `Could not reach that URL: ${(err as Error).message}`,
      err,
    );
  }
  if (res.status === 403 || res.status === 401) {
    throw new ExtractionError(
      "Substack refused the request (HTTP " +
        res.status +
        "). The source may require sign-in or may be blocking hosted requests.",
    );
  }
  if (!res.ok) {
    throw new ExtractionError(`Substack returned HTTP ${res.status} for ${url}`);
  }
  const html = await readText(res);
  if (
    !html.includes("substackcdn.com") &&
    !html.includes("available-content") &&
    !html.includes('class="body markup"') &&
    !html.includes("substack.com")
  ) {
    throw new ExtractionError("That page doesn't look like a Substack article.");
  }
  return html;
}

/* ------------------------------------------------------------------ */
/*  DOM cleanup                                                        */
/* ------------------------------------------------------------------ */

/**
 * Selectors for Substack's interactive chrome, which is interleaved with
 * the prose inside `.body.markup` and has no business in a PDF.
 *
 * The heading anchor widget is the important one: every `<h2>` now ends
 * with a nested `<div class="header-anchor-parent">` containing a button
 * and an SVG. Left in place it injects stray line breaks (and, for
 * `.pencraft` share widgets, whole paragraphs of button labels) into the
 * extracted text.
 */
const CHROME_SELECTORS = [
  ".header-anchor-parent",
  ".header-anchor",
  ".subscription-widget-wrap",
  ".subscription-widget",
  ".subscribe-widget",
  ".button-wrapper",
  ".image-link-expand",
  ".pencraft.pc-display-contents",
  ".post-ufi",
  ".like-button-container",
  ".comments-section",
  ".paywall-jump",
  ".share-dialog",
  ".poll-vote-button",
  ".digest-post-embed .pencraft",
  "button",
  "svg",
  "script",
  "style",
  "noscript",
  "form",
  "input",
  "[aria-hidden='true']",
].join(", ");

function stripChrome($: cheerio.CheerioAPI, root: AnyNode) {
  root.find(CHROME_SELECTORS).remove();
  // KaTeX renders every formula twice — once as MathML for screen
  // readers, once as styled HTML. Keeping both yields doubled text like
  // "5α5α". Drop the MathML half and keep the visual one.
  root.find(".katex-mathml, annotation, math").remove();
}

/* ------------------------------------------------------------------ */
/*  Inline runs                                                        */
/* ------------------------------------------------------------------ */

/**
 * Convert inline HTML into styled runs.
 *
 * Recognised: <strong>/<b>, <em>/<i>, <sup>, <sub>, <code>, <a href>,
 * <br>, and Substack's `.footnote-anchor` (a link whose text is the
 * footnote number — rendered as a superscript, not a link, because the
 * jump target doesn't exist in a PDF).
 *
 * Text nodes are pushed with the styling that is active at that exact
 * moment, which is what makes a bold lead-in inside a paragraph come out
 * bold rather than being folded into one flat run.
 */
function parseInlineRuns(
  $: cheerio.CheerioAPI,
  node: AnyNode,
  baseUrl: string,
): InlineRun[] {
  const runs: InlineRun[] = [];

  interface Style {
    bold?: boolean;
    italic?: boolean;
    superscript?: boolean;
    code?: boolean;
    link?: string;
  }

  const pushText = (text: string, style: Style) => {
    if (!text) return;
    runs.push({
      text,
      bold: style.bold,
      italic: style.italic,
      superscript: style.superscript,
      link: style.link,
    });
  };

  const walk = (n: AnyNode, style: Style) => {
    n.contents().each((_, child) => {
      if (child.type === "text") {
        pushText(child.data ?? "", style);
        return;
      }
      if (child.type !== "tag") return;

      const $child = $(child) as unknown as AnyNode;
      const tag = child.name?.toLowerCase() ?? "";

      if (tag === "br") {
        runs.push({ text: "\n", ...style });
        return;
      }

      // Block-level tags nested inside inline content (Substack wraps
      // list-item text in <p>, table cells in <p>, etc.). Emit newline
      // boundaries so the paragraphs stay distinct.
      if (BLOCK_TAGS.has(tag)) {
        if (runs.length && !runs[runs.length - 1].text.endsWith("\n")) {
          runs.push({ text: "\n", ...style });
        }
        walk($child, style);
        if (runs.length && !runs[runs.length - 1].text.endsWith("\n")) {
          runs.push({ text: "\n", ...style });
        }
        return;
      }

      const next: Style = { ...style };
      if (tag === "strong" || tag === "b") next.bold = true;
      if (tag === "em" || tag === "i" || tag === "cite") next.italic = true;
      if (tag === "sup") next.superscript = true;
      if (tag === "u" || tag === "mark") {
        /* no dedicated style — render as-is */
      }
      if (tag === "a") {
        // A footnote reference: keep the number as a superscript marker.
        if ($child.hasClass("footnote-anchor")) {
          const label = $child.text().trim();
          if (label) pushText(label, { ...next, superscript: true, link: undefined });
          return;
        }
        next.link = absolutize($child.attr("href"), baseUrl);
      }
      if (tag === "sub") {
        // No subscript support in the renderer; parentheses keep the
        // meaning of things like H(2)O without silently merging digits.
        const label = $child.text().trim();
        if (label) pushText(`(${label})`, next);
        return;
      }
      walk($child, next);
    });
  };

  walk(node, {});
  return trimRuns(mergeRuns(runs));
}

const BLOCK_TAGS = new Set([
  "p",
  "div",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "section",
  "article",
  "figure",
  "figcaption",
]);

/** Merge adjacent runs that share styling; drop empty ones. */
function mergeRuns(runs: InlineRun[]): InlineRun[] {
  const out: InlineRun[] = [];
  for (const run of runs) {
    if (!run.text) continue;
    const last = out[out.length - 1];
    if (
      last &&
      !!last.bold === !!run.bold &&
      !!last.italic === !!run.italic &&
      !!last.superscript === !!run.superscript &&
      last.link === run.link
    ) {
      last.text += run.text;
    } else {
      out.push({ ...run });
    }
  }
  return out;
}

/**
 * Trim whitespace at the edges of a run array.
 *
 * `parseInlineRuns` inserts `\n` runs around block-level tags, so a
 * `<li><p>text</p></li>` produces a leading and trailing newline. Left in
 * place those render as blank lines under every bullet, which is what
 * made nested lists look broken.
 */
function trimRuns(runs: InlineRun[]): InlineRun[] {
  const out = runs.slice();
  while (out.length && !out[0].text.trim()) out.shift();
  while (out.length && !out[out.length - 1].text.trim()) out.pop();
  if (out.length) {
    out[0] = { ...out[0], text: out[0].text.replace(/^\s+/, "") };
    const lastIdx = out.length - 1;
    out[lastIdx] = { ...out[lastIdx], text: out[lastIdx].text.replace(/\s+$/, "") };
  }
  // Collapse runs of spaces inside each run — HTML collapses whitespace
  // and Substack's markup is full of newline-indented source.
  return out
    .map((r) => ({ ...r, text: r.text.replace(/[ \t]*\n[ \t]*/g, "\n").replace(/[ \t]{2,}/g, " ") }))
    .filter((r) => r.text.length > 0);
}

function runsText(runs: InlineRun[]): string {
  return runs.map((r) => r.text).join("");
}

/* ------------------------------------------------------------------ */
/*  Block parsing                                                      */
/* ------------------------------------------------------------------ */

interface ParseState {
  $: cheerio.CheerioAPI;
  baseUrl: string;
  blocks: Block[];
  /** Guards against pathological nesting in hand-written HTML. */
  depth: number;
}

/** Container tags we descend into rather than flattening to a paragraph. */
const CONTAINER_TAGS = new Set(["div", "section", "article", "main", "aside", "span"]);

/** Substack widgets that carry no article content. */
const SKIPPED_COMPONENTS = new Set([
  "SubscribeWidgetToDOM",
  "SubscribeWidget",
  "ButtonCreateButton",
  "PaywallCTA",
  "PollToDOM",
  "Poll",
  "ShareWidget",
  "CommentInput",
  "GiftSubscriptionWidget",
]);

/** Widgets whose content is playable media a PDF can't hold. */
const MEDIA_COMPONENTS = new Set([
  "YoutubeVideoToDOM",
  "NativeVideoEmbed",
  "AudioEmbedPlayer",
  "SpotifyEmbed",
  "VimeoVideoToDOM",
]);

function bodyToBlocks(
  $: cheerio.CheerioAPI,
  body: AnyNode,
  baseUrl: string,
): Block[] {
  const state: ParseState = { $, baseUrl, blocks: [], depth: 0 };
  walkChildren(state, body);
  return mergeAdjacentLists(state.blocks);
}

function walkChildren(state: ParseState, parent: AnyNode) {
  parent.children().each((_, el) => {
    handleNode(state, state.$(el) as unknown as AnyNode);
  });
}

function handleNode(state: ParseState, node: AnyNode) {
  const { $, baseUrl } = state;
  const el = node.get(0) as { tagName?: string } | undefined;
  const tag = el?.tagName?.toLowerCase() ?? "";

  // --- Substack's own embed components ---------------------------------
  // Each of these is a whole widget rather than prose. Without special
  // handling the generic container walk descends into them and emits the
  // widget's furniture as content — a linked post's headline became a
  // document heading (and a PDF bookmark), and its "Read full story"
  // button became a paragraph.
  const component = node.attr("data-component-name") ?? "";

  if (component === "DigestPostEmbed" || (node.attr("class") ?? "").includes("digestPostEmbed")) {
    pushLinkedPost(state, node);
    return;
  }
  if (SKIPPED_COMPONENTS.has(component)) return;
  if (MEDIA_COMPONENTS.has(component)) {
    const href =
      absolutize(node.find("a[href]").first().attr("href"), baseUrl) ??
      absolutize(node.find("iframe[src]").first().attr("src"), baseUrl);
    state.blocks.push({
      type: "note",
      text: href
        ? `Embedded ${component.includes("Youtube") ? "video" : "media"} (not included in the PDF): ${href}`
        : "Embedded media is not included in the PDF.",
    });
    return;
  }

  // --- Embedded tweet -----------------------------------------------
  if (
    component === "Twitter2ToDOM" ||
    node.hasClass("tweet") ||
    node.find('[data-component-name="Twitter2ToDOM"]').length
  ) {
    if (pushTweet(state, node)) return;
  }

  // --- Images ---------------------------------------------------------
  if (node.hasClass("captioned-image-container") || tag === "figure") {
    pushImage(state, node);
    return;
  }
  if (tag === "img") {
    const url = pickImageUrl(node, baseUrl);
    if (url) state.blocks.push({ type: "image", url, alt: node.attr("alt")?.trim() || undefined });
    return;
  }

  // --- Headings -------------------------------------------------------
  if (/^h[1-6]$/.test(tag)) {
    const runs = parseInlineRuns($, node, baseUrl);
    const text = runsText(runs).trim();
    if (!text) return;
    const raw = Number(tag[1]);
    const level = (raw >= 4 ? 4 : raw) as 1 | 2 | 3 | 4;
    state.blocks.push({ type: "heading", level, text, runs });
    return;
  }

  // --- Quotes ---------------------------------------------------------
  if (tag === "blockquote" || node.hasClass("blockquote") || node.hasClass("pullquote")) {
    const runs = parseInlineRuns($, node, baseUrl);
    const text = runsText(runs).trim();
    if (text) state.blocks.push({ type: "quote", text, runs });
    return;
  }

  // --- Lists ----------------------------------------------------------
  if (tag === "ul" || tag === "ol") {
    const ordered = tag === "ol";
    const items = parseListItems(state, node, ordered);
    if (items.length) {
      const start = Number(node.attr("start"));
      state.blocks.push({
        type: "list",
        ordered,
        items,
        start: Number.isFinite(start) && start > 0 ? start : undefined,
      });
    }
    return;
  }

  // --- Tables ---------------------------------------------------------
  if (tag === "table") {
    const table = parseTable(state, node);
    if (table.rows.length) state.blocks.push(table);
    return;
  }

  // --- Code -----------------------------------------------------------
  if (tag === "pre") {
    const text = node.text().replace(/\s+$/, "");
    if (text.trim()) state.blocks.push({ type: "code", text });
    return;
  }

  if (tag === "hr") {
    state.blocks.push({ type: "divider" });
    return;
  }

  // --- Iframe embeds (YouTube, Spotify, …) -----------------------------
  if (tag === "iframe") {
    const src = absolutize(node.attr("src"), baseUrl);
    if (src) {
      state.blocks.push({ type: "note", text: `Embedded media (not included in the PDF): ${src}` });
    }
    return;
  }

  // --- Paragraphs -------------------------------------------------------
  if (tag === "p") {
    // A paragraph whose only content is an image.
    const img = node.find("img").first();
    if (img.length && !node.text().trim()) {
      const url = pickImageUrl(img as unknown as AnyNode, baseUrl);
      if (url) state.blocks.push({ type: "image", url, alt: img.attr("alt")?.trim() || undefined });
      return;
    }
    const runs = parseInlineRuns($, node, baseUrl);
    const text = runsText(runs).trim();
    if (text) state.blocks.push({ type: "paragraph", text, runs });
    return;
  }

  // --- Generic containers ------------------------------------------------
  // Descend instead of flattening. The previous version turned an entire
  // <div> section into one giant paragraph, destroying every heading,
  // list and image inside it.
  if (CONTAINER_TAGS.has(tag)) {
    if (state.depth > 12) return;
    const hasBlockChildren = node.children().filter((_, child) => {
      const name = (child as { tagName?: string }).tagName?.toLowerCase() ?? "";
      return (
        BLOCK_TAGS.has(name) ||
        CONTAINER_TAGS.has(name) ||
        ["ul", "ol", "table", "pre", "hr", "img", "iframe"].includes(name)
      );
    }).length > 0;

    if (hasBlockChildren) {
      state.depth += 1;
      walkChildren(state, node);
      state.depth -= 1;
      return;
    }
    const runs = parseInlineRuns($, node, baseUrl);
    const text = runsText(runs).trim();
    if (text) state.blocks.push({ type: "paragraph", text, runs });
    return;
  }

  // --- Anything else ------------------------------------------------------
  const runs = parseInlineRuns($, node, baseUrl);
  const text = runsText(runs).trim();
  if (text) state.blocks.push({ type: "paragraph", text, runs });
}

/**
 * Consecutive `<ul>`s that Substack emits as separate siblings read as
 * one list. Merging them avoids a visual gap mid-list.
 */
function mergeAdjacentLists(blocks: Block[]): Block[] {
  const out: Block[] = [];
  for (const block of blocks) {
    const prev = out[out.length - 1];
    if (
      block.type === "list" &&
      prev?.type === "list" &&
      prev.ordered === block.ordered &&
      block.start === undefined
    ) {
      prev.items = prev.items.concat(block.items);
      continue;
    }
    out.push(block);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/*  Lists                                                              */
/* ------------------------------------------------------------------ */

/**
 * Parse a `<ul>`/`<ol>` into a `ListItem` tree.
 *
 * Each item's own text excludes any nested list, so sub-bullets stay
 * sub-bullets instead of being flattened into the parent's text by
 * cheerio's `.text()`. Nested lists are found anywhere inside the item
 * (Substack sometimes wraps them in a `<div>`), not just as direct
 * children.
 */
function parseListItems(state: ParseState, listNode: AnyNode, _ordered: boolean): ListItem[] {
  const { $, baseUrl } = state;
  const items: ListItem[] = [];

  listNode.children("li").each((_, liEl) => {
    const li = $(liEl) as unknown as AnyNode;

    // Nested lists belonging to *this* item (not to a deeper one).
    const nested = li.find("ul,ol").filter((_i, sub) => {
      const parentLi = $(sub).parentsUntil(listNode, "li").first();
      return parentLi.length === 0 || parentLi.get(0) === liEl;
    });

    // Work on a copy with the nested lists removed so the item's own
    // text is just its own text.
    const clone = $(`<div>${li.html() ?? ""}</div>`) as unknown as AnyNode;
    clone.find("ul,ol").remove();

    const runs = parseInlineRuns($, clone, baseUrl);
    const text = runsText(runs).trim();

    const children: ListItem[] = [];
    let childrenOrdered = false;
    nested.each((_i, sub) => {
      const $sub = $(sub) as unknown as AnyNode;
      const subTag = (sub as { tagName?: string }).tagName?.toLowerCase() ?? "ul";
      const subItems = parseListItems(state, $sub, subTag === "ol");
      if (subItems.length) {
        if (subTag === "ol") childrenOrdered = true;
        children.push(...subItems);
      }
    });

    if (text || children.length) {
      items.push({
        text,
        runs: runs.length ? runs : undefined,
        children: children.length ? children : undefined,
        childrenOrdered: children.length ? childrenOrdered : undefined,
      });
    }
  });

  return items;
}

/* ------------------------------------------------------------------ */
/*  Tables                                                             */
/* ------------------------------------------------------------------ */

/**
 * Parse a `<table>`.
 *
 * Empty cells are preserved: dropping them (as the previous version did)
 * shifted every following cell one column to the left, silently
 * scrambling the data in any table with a blank cell.
 */
function parseTable(
  state: ParseState,
  tableNode: AnyNode,
): { type: "table"; rows: TableRow[]; caption?: string } {
  const { $, baseUrl } = state;
  const rows: TableRow[] = [];
  const caption = tableNode.find("caption").first().text().trim() || undefined;

  // `find("tr")` already includes rows in thead/tbody and direct
  // children, so it's the single source of truth — combining it with
  // `children("tr")` produced duplicated rows.
  tableNode.find("tr").each((_, tr) => {
    const $tr = $(tr) as unknown as AnyNode;
    const inHead = $tr.parents("thead").length > 0;
    const cells: TableCell[] = [];

    $tr.children("th,td").each((_i, cellEl) => {
      const $cell = $(cellEl) as unknown as AnyNode;
      const isHeader =
        inHead || (cellEl as { tagName?: string }).tagName?.toLowerCase() === "th";
      const runs = parseInlineRuns($, $cell, baseUrl);
      const text = runsText(runs).trim();
      const cell: TableCell = {
        text,
        runs: runs.length ? runs : undefined,
        header: isHeader || undefined,
      };
      cells.push(cell);
      // A colspan occupies extra grid columns; pad so later cells in the
      // row still line up under the right headers.
      const span = Number($cell.attr("colspan"));
      for (let i = 1; i < (Number.isFinite(span) ? span : 1); i++) {
        cells.push({ text: "" });
      }
    });

    if (cells.some((c) => c.text)) rows.push({ cells });
  });

  // A leading all-bold row is a header row in disguise — common in
  // Substack tables, which have no <thead>.
  if (rows.length > 1 && !rows[0].cells.some((c) => c.header)) {
    const allBold = rows[0].cells.every(
      (c) => !c.text || (c.runs?.length && c.runs.every((r) => r.bold || !r.text.trim())),
    );
    if (allBold) {
      rows[0].cells = rows[0].cells.map((c) => ({ ...c, header: true }));
    }
  }

  return { type: "table", rows, caption };
}

/* ------------------------------------------------------------------ */
/*  Images                                                             */
/* ------------------------------------------------------------------ */

/**
 * Pick the best available source for an `<img>`.
 *
 * Substack serves a `srcset` with several widths; we take the widest
 * that isn't absurd, then fall back to `src` / `data-src`. Everything is
 * resolved against the article URL so relative sources still work.
 */
function pickImageUrl(img: AnyNode, baseUrl: string): string | undefined {
  const srcset = img.attr("srcset");
  if (srcset) {
    let best: { url: string; width: number } | null = null;
    for (const entry of srcset.split(",")) {
      const [rawUrl, descriptor] = entry.trim().split(/\s+/);
      if (!rawUrl) continue;
      const width = descriptor?.endsWith("w") ? Number(descriptor.slice(0, -1)) : 0;
      if (!best || (width > best.width && width <= 2400)) {
        best = { url: rawUrl, width };
      }
    }
    if (best) {
      const resolved = absolutize(best.url, baseUrl);
      if (resolved) return resolved;
    }
  }
  return (
    absolutize(img.attr("src"), baseUrl) ??
    absolutize(img.attr("data-src"), baseUrl) ??
    undefined
  );
}

/** Push an image block for a `<figure>` / `.captioned-image-container`. */
function pushImage(state: ParseState, node: AnyNode) {
  const { baseUrl } = state;
  const img = node.find("img").first();
  if (!img.length) return;

  // Substack stashes the un-resized original on the wrapping link and in
  // a `data-attrs` JSON blob; either beats the CDN thumbnail in `src`.
  // Whichever we pick, the plain `src` is kept as a fallback so a stale
  // original never costs us the picture entirely.
  const srcUrl = pickImageUrl(img as unknown as AnyNode, baseUrl);
  let url: string | undefined;

  const attrs = node.find("[data-attrs]").first().attr("data-attrs");
  if (attrs) {
    try {
      const json = JSON.parse(decodeEntities(attrs)) as { src?: string };
      url = absolutize(json.src, baseUrl);
    } catch {
      /* fall through to the DOM */
    }
  }
  if (!url) {
    const link = node.find("a.image-link, a.image-link-expand").first().attr("href");
    const linkUrl = absolutize(link, baseUrl);
    if (linkUrl && /\.(png|jpe?g|webp|gif|avif)(\?|$)/i.test(linkUrl)) url = linkUrl;
  }
  if (!url) url = srcUrl;
  if (!url) return;

  const caption = node.find("figcaption").first().text().trim();
  state.blocks.push({
    type: "image",
    url,
    fallbackUrl: srcUrl && srcUrl !== url ? srcUrl : undefined,
    caption: caption || undefined,
    alt: img.attr("alt")?.trim() || undefined,
  });
}

/**
 * Render Substack's "embedded post" card (`DigestPostEmbed`) as a single
 * reference line rather than letting its headline, thumbnail and
 * "Read full story" button leak into the article as content.
 */
function pushLinkedPost(state: ParseState, node: AnyNode) {
  const { baseUrl } = state;
  const href = absolutize(node.find("a[href]").first().attr("href"), baseUrl);
  const title = node.find("h1,h2,h3").first().text().trim();
  if (!href && !title) return;

  const runs: InlineRun[] = [{ text: "Linked post: ", italic: true }];
  if (title) runs.push({ text: title, bold: true, link: href });
  if (href) {
    if (title) runs.push({ text: " — " });
    runs.push({ text: href, link: href });
  }
  state.blocks.push({ type: "paragraph", text: runsText(runs), runs });
}

/** Substack's own decorative images that shouldn't appear as content. */
function isJunkImage(url: string): boolean {
  const u = url.toLowerCase();
  return (
    u.includes("avatar") ||
    u.includes("/img/avatars/") ||
    u.includes("substack.com/img/email/") ||
    /_(20x20|40x40|64x64|80x80|96x96)\b/.test(u) ||
    u.endsWith("/favicon.ico")
  );
}

/* ------------------------------------------------------------------ */
/*  Embedded tweets                                                    */
/* ------------------------------------------------------------------ */

/**
 * Render an embedded tweet from the `data-attrs` JSON Substack stores on
 * the embed container. Parsing the JSON is far cleaner than walking the
 * rendered DOM, which mashes the name, handle, body and engagement
 * counts into one run-on string.
 */
function pushTweet(state: ParseState, node: AnyNode): boolean {
  const raw =
    node.attr("data-attrs") || node.find("[data-attrs]").first().attr("data-attrs");
  if (!raw) return false;

  interface TweetAttrs {
    name?: string;
    username?: string;
    date?: string;
    full_text?: string;
    quoted_tweet?: TweetAttrs;
    photos?: Array<{ url?: string; media_url_https?: string; alt_text?: string }>;
  }

  let json: TweetAttrs;
  try {
    json = JSON.parse(decodeEntities(raw)) as TweetAttrs;
  } catch {
    return false;
  }
  if (!json.full_text && !json.name) return false;

  const lines: string[] = [];
  const header = [json.name, json.username ? `(@${json.username})` : ""]
    .filter(Boolean)
    .join(" ");
  if (header) lines.push(header);
  if (json.full_text) lines.push(json.full_text.trim());
  const quoted = json.quoted_tweet;
  if (quoted?.full_text) {
    lines.push(
      `\nQuoting ${quoted.name ?? ""}${quoted.username ? ` (@${quoted.username})` : ""}:\n` +
        quoted.full_text.trim(),
    );
  }

  if (lines.length) state.blocks.push({ type: "quote", text: lines.join("\n") });

  for (const photo of json.photos ?? []) {
    const url = absolutize(photo.url || photo.media_url_https, state.baseUrl);
    if (url) state.blocks.push({ type: "image", url, caption: photo.alt_text || undefined });
  }
  return true;
}

/* ------------------------------------------------------------------ */
/*  Footnotes                                                          */
/* ------------------------------------------------------------------ */

/**
 * Substack renders footnotes in their own `<div class="footnote">` blocks
 * after the article body. The old extractor never looked at them, so
 * every superscript reference in the text pointed at nothing. We append
 * them as a proper numbered section at the end of the PDF.
 */
function extractFootnotes(
  $: cheerio.CheerioAPI,
  scope: AnyNode,
  baseUrl: string,
): Block[] {
  const notes = scope.find("div.footnote");
  if (!notes.length) return [];

  const collected: Array<{ number: string; runs: InlineRun[]; text: string }> = [];
  notes.each((_, el) => {
    const $note = $(el) as unknown as AnyNode;
    const number = $note.find(".footnote-number").first().text().trim();
    const content = $note.find(".footnote-content").first();
    const target = (content.length ? content : $note) as unknown as AnyNode;
    const runs = parseInlineRuns($, target, baseUrl);
    const text = runsText(runs).trim();
    if (text) collected.push({ number, runs, text });
  });

  if (!collected.length) return [];

  // When the footnotes are simply numbered 1..n the list's own numbering
  // says it better than a "1." glued onto the front of each body.
  const sequential = collected.every((n, i) => Number(n.number) === i + 1);
  const items: ListItem[] = collected.map((note) => {
    if (sequential) return { text: note.text, runs: note.runs };
    const label = note.number ? `${note.number}. ` : "";
    return {
      text: `${label}${note.text}`,
      runs: label ? [{ text: label, bold: true }, ...note.runs] : note.runs,
    };
  });

  return [
    { type: "divider" },
    { type: "heading", level: 2, text: "Footnotes" },
    { type: "list", ordered: sequential, items },
  ];
}

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

function decodeEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

/** Rough reading time from the extracted blocks (200 wpm). */
function estimateReadingMinutes(blocks: Block[]): number | undefined {
  let words = 0;
  const countItems = (items: ListItem[]) => {
    for (const item of items) {
      words += item.text.split(/\s+/).filter(Boolean).length;
      if (item.children) countItems(item.children);
    }
  };
  for (const block of blocks) {
    switch (block.type) {
      case "paragraph":
      case "heading":
      case "quote":
      case "code":
      case "note":
        words += block.text.split(/\s+/).filter(Boolean).length;
        break;
      case "list":
        countItems(block.items);
        break;
      case "table":
        for (const row of block.rows) {
          for (const cell of row.cells) {
            words += cell.text.split(/\s+/).filter(Boolean).length;
          }
        }
        break;
    }
  }
  if (!words) return undefined;
  return Math.max(1, Math.round(words / 200));
}

/** Remove images that are Substack UI furniture, plus the cover image if
 *  it also leads the body (otherwise it appears twice in the PDF). */
function cleanImageBlocks(blocks: Block[], coverUrl?: string): Block[] {
  const seen = new Set<string>();
  if (coverUrl) seen.add(normalizeImageKey(coverUrl));
  return blocks.filter((block) => {
    if (block.type !== "image") return true;
    if (!block.url || isJunkImage(block.url)) return false;
    const key = normalizeImageKey(block.url);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Two Substack URLs can point at the same picture through different CDN
 * transforms, so compare the underlying asset path rather than the URL.
 */
function normalizeImageKey(url: string): string {
  const decoded = (() => {
    try {
      return decodeURIComponent(url);
    } catch {
      return url;
    }
  })();
  const match = decoded.match(/([^/]+\.(?:png|jpe?g|webp|gif|avif))(?:\?|$)/i);
  return (match ? match[1] : decoded).toLowerCase();
}

/* ------------------------------------------------------------------ */
/*  Substack JSON API path                                             */
/* ------------------------------------------------------------------ */

interface SubstackPostApiResponse {
  post?: {
    title?: string;
    subtitle?: string;
    canonical_url?: string;
    post_date?: string;
    body_html?: string;
    cover_image?: string | null;
    audience?: string;
    publishedBylines?: Array<{ name?: string; handle?: string }>;
  };
}

async function extractSubstackByApi(
  postId: string,
  originalUrl: string,
): Promise<ExtractedArticle> {
  const apiUrl = `https://substack.com/api/v1/posts/by-id/${postId}`;
  let res: Response;
  try {
    res = await sourceFetch(apiUrl, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      redirect: "follow",
    });
  } catch (err) {
    throw new ExtractionError(
      `Could not reach the Substack API: ${(err as Error).message}`,
      err,
    );
  }

  if (res.status === 404) {
    throw new ExtractionError(
      `Substack post ${postId} was not found. It may be deleted or subscriber-only.`,
    );
  }
  if (!res.ok) {
    throw new ExtractionError(`Substack API returned HTTP ${res.status} for post ${postId}.`);
  }

  let data: SubstackPostApiResponse;
  try {
    data = (await readJson<unknown>(res)) as SubstackPostApiResponse;
  } catch (err) {
    throw new ExtractionError("Substack API returned malformed JSON.", err);
  }

  const post = data.post;
  if (!post?.title) {
    throw new ExtractionError("Substack API response did not include a post.");
  }
  const bodyHtml = post.body_html ?? "";
  if (!bodyHtml.trim()) {
    throw new ExtractionError(
      "Substack returned an empty body — the post is probably paywalled.",
    );
  }

  const baseUrl = post.canonical_url || originalUrl;
  const $ = cheerio.load(`<div id="__root">${bodyHtml}</div>`);
  const root = $("#__root") as unknown as AnyNode;
  stripChrome($, root);

  const blocks = bodyToBlocks($, root, baseUrl);
  const footnotes = extractFootnotes($, root, baseUrl);
  const coverImageUrl = post.cover_image || undefined;
  const cleaned = cleanImageBlocks(blocks, coverImageUrl).concat(footnotes);

  const byline = post.publishedBylines?.[0];
  return {
    source: "substack",
    sourceUrl: originalUrl,
    title: decodeEntities(post.title),
    subtitle: post.subtitle ? decodeEntities(post.subtitle) : undefined,
    author: byline?.name ? decodeEntities(byline.name) : undefined,
    authorHandle: byline?.handle,
    publishedAt: post.post_date,
    coverImageUrl,
    blocks: cleaned,
    readingMinutes: estimateReadingMinutes(cleaned),
  };
}

/* ------------------------------------------------------------------ */
/*  HTML path                                                          */
/* ------------------------------------------------------------------ */

async function extractSubstackFromHtml(url: string): Promise<ExtractedArticle> {
  const html = await fetchSubstackHtml(url);
  const $ = cheerio.load(html);

  const canonical = $('link[rel="canonical"]').attr("href")?.trim();
  const baseUrl = canonical || url;

  const title =
    decodeEntities(
      $('meta[property="og:title"]').attr("content")?.trim() ||
        $("h1.post-title").first().text().trim() ||
        $("h1").first().text().trim() ||
        $("title").first().text().trim() ||
        "",
    ) || "";
  if (!title) throw new ExtractionError("Could not find the article title on that page.");

  const subtitle =
    $("h3.subtitle").first().text().trim() ||
    decodeEntities($('meta[property="og:description"]').attr("content")?.trim() || "") ||
    undefined;

  const author =
    $('meta[name="author"]').attr("content")?.trim() ||
    $('meta[property="article:author"]').attr("content")?.trim() ||
    $(".byline-names a").first().text().trim() ||
    $(".author-name").first().text().trim() ||
    undefined;

  let authorHandle: string | undefined;
  try {
    const u = new URL(baseUrl);
    if (u.hostname.endsWith(".substack.com")) {
      authorHandle = u.hostname.replace(/\.substack\.com$/, "");
    }
  } catch {
    /* ignore */
  }

  const publishedAt =
    $('meta[property="article:published_time"]').attr("content")?.trim() ||
    $('meta[name="published_at"]').attr("content")?.trim() ||
    $("time[datetime]").first().attr("datetime")?.trim() ||
    undefined;

  // Pick the body container. `.first()` always returns a (possibly
  // empty) selection, so the previous `||` chain never actually fell
  // through to its alternatives — each candidate needs a length check.
  const candidates = [
    "div.body.markup",
    "div.available-content div.body",
    "div.available-content",
    "div.post-content",
    "article",
  ];
  let body: AnyNode | null = null;
  for (const selector of candidates) {
    const found = $(selector).first() as unknown as AnyNode;
    if (found.length && found.text().trim()) {
      body = found;
      break;
    }
  }
  if (!body) {
    throw new ExtractionError(
      "Found the page but not the article body — the post may be paywalled or rendered by JavaScript.",
    );
  }

  const paywalled = $(".paywall, .paywall-content, [data-component-name*='Paywall']").length > 0;

  stripChrome($, body);
  const blocks = bodyToBlocks($, body, baseUrl);

  // Footnotes live next to the body, not inside it.
  const scope = ($("div.available-content").first().length
    ? $("div.available-content").first()
    : $("body").first()) as unknown as AnyNode;
  const footnotes = extractFootnotes($, scope, baseUrl);

  let coverImageUrl = $('meta[property="og:image"]').attr("content")?.trim() || undefined;
  if (coverImageUrl && isJunkImage(coverImageUrl)) coverImageUrl = undefined;

  const cleaned = cleanImageBlocks(blocks, coverImageUrl).concat(footnotes);
  if (!cleaned.length) {
    throw new ExtractionError(
      "The article body was empty after parsing — the post may be subscriber-only.",
    );
  }

  return {
    source: "substack",
    sourceUrl: url,
    title,
    subtitle,
    author: author ? decodeEntities(author) : undefined,
    authorHandle,
    publishedAt,
    coverImageUrl,
    blocks: cleaned,
    readingMinutes: estimateReadingMinutes(cleaned),
    warning: paywalled
      ? "This post is partly subscriber-only; the PDF contains the free preview."
      : undefined,
  };
}

/** Find a post's numeric ID so we can fall back to the JSON API. */
async function tryLookupPostId(url: string): Promise<string | null> {
  try {
    const res = await sourceFetch(url, { headers: { "User-Agent": USER_AGENT }, redirect: "follow" });
    if (!res.ok) return null;
    const html = await readText(res);
    const match =
      html.match(/"post_id"\s*:\s*"?(\d+)"?/) ||
      html.match(/data-post-id="(\d+)"/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

export async function extractSubstack(url: string): Promise<ExtractedArticle> {
  const parsed = parseSubstackUrl(url);
  if (parsed.kind === "invalid") {
    throw new ExtractionError(
      "That doesn't look like a Substack article URL. Expected something like " +
        "https://example.substack.com/p/slug, https://substack.com/@handle/p-12345, " +
        "or https://substack.com/home/post/p-12345.",
    );
  }

  if (parsed.kind === "api") return extractSubstackByApi(parsed.postId, url);

  try {
    return await extractSubstackFromHtml(parsed.url);
  } catch (err) {
    const postId = await tryLookupPostId(parsed.url);
    if (postId) {
      try {
        return await extractSubstackByApi(postId, url);
      } catch {
        throw err; // report the original, more specific failure
      }
    }
    throw err;
  }
}
