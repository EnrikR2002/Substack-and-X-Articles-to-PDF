// The app's own link and post reader, run with a stand-in for the network.
//   node --test scripts/extractors.test.mjs   (Node 22.18 or newer)
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Do what Next.js does for the app: fill in ".ts" on imports and turn TypeScript into JavaScript.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith(".") && context.parentURL) {
      const file = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(file))) return next(file.href, context);
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.endsWith(".ts")) return next(url, context);
    const source = stripTypeScriptTypes(readFileSync(fileURLToPath(url), "utf8"), { mode: "transform" });
    return { format: "module", source, shortCircuit: true };
  },
});
const { extractArticle } = await import("../src/lib/extractors/index.ts");

const POST = { id_str: "2012378465664745795", text: "A short post", user: { name: "Example", screen_name: "example" } };
const PAGE =
  '<html><head><meta property="og:title" content="A post"></head><body><article><h1 class="post-title">A post</h1>' +
  '<div class="available-content"><div class="body markup"><p>Body text of the post.</p></div></div></article></body></html>';

async function read(t, link, post = {}) {
  t.mock.method(globalThis, "fetch", async (address) => {
    const host = new URL(String(address)).hostname;
    if (host === "cdn.syndication.twimg.com") return Response.json({ ...POST, ...post });
    if (host.endsWith(".substack.com")) return new Response(PAGE, { headers: { "content-type": "text/html" } });
    throw new Error(`Unexpected request to ${host}`);
  });
  return extractArticle(link);
}

for (const link of [
  "https://x.com/example/status/2012378465664745795",
  "x.com/example/status/2012378465664745795",
  "  www.x.com/example/status/2012378465664745795 ",
  "mobile.twitter.com/example/status/2012378465664745795",
]) {
  test(`reads the X post at "${link}"`, async (t) => {
    const article = await read(t, link);
    assert.equal(article.source, "x");
    assert.equal(article.blocks[0].text, "A short post");
  });
}

for (const link of ["https://example.substack.com/p/a-post", "example.substack.com/p/a-post"]) {
  test(`reads the Substack post at "${link}"`, async (t) => {
    const article = await read(t, link);
    assert.equal(article.source, "substack");
    assert.ok(article.blocks.some((block) => block.text === "Body text of the post."));
  });
}

const X_LINK = "https://x.com/example/status/2012378465664745795";
const words = (article) => article.blocks.filter((block) => block.type === "paragraph").map((block) => block.text).join("\n\n");

test("keeps the last characters of an X post with emoji", async (t) => {
  const said = "Big news 🚀🔥🎉 we ship today";
  // X counts each emoji as one character and adds the media link after the range.
  const post = { text: `${said} https://t.co/abc`, display_text_range: [0, Array.from(said).length] };
  assert.equal(words(await read(t, X_LINK, post)), said);
});

test("shows & < > in an X post as typed", async (t) => {
  const text = "Q&amp;A: is 2 &lt; 3 &gt; 1? Write &amp;lt; for a bracket";
  assert.equal(words(await read(t, X_LINK, { text })), "Q&A: is 2 < 3 > 1? Write &lt; for a bracket");
});

test("does not cut a long X post to the length of its short text", async (t) => {
  const text = "The start of a long post";
  const whole = `${text} and everything that comes after it.`;
  const post = { text, display_text_range: [0, text.length], note_tweet: { text: whole } };
  assert.equal(words(await read(t, X_LINK, post)), whole);
});
