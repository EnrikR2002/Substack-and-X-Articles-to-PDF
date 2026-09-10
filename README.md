# Article → PDF

Paste a Substack or X (Twitter) link, get a clean, bookmarked PDF you can
read offline.

- **Substack** — full text with headings, nested bullets, numbered lists,
  tables, blockquotes, code blocks, footnotes, clickable links and images.
  Custom domains, `substack.com/@handle/p-123`, and `open.substack.com`
  share links all work.
- **X / Twitter** — post text, quoted posts and media. X articles convert
  with full text, headings, lists, code blocks, cover image and inline images.
- Greek letters, arrows, maths symbols and typographic punctuation
  (5α-reductase, 3β-HSD, ≤, →, µg, 37 °C, “curly quotes”, em dashes) all
  render correctly — the PDF embeds real Unicode fonts.
- Long infographics are sliced across full-width pages instead of being
  shrunk into an unreadable strip.
- Every heading becomes a PDF bookmark, so a 120-page post is navigable.

---

## Run it on your own machine

This is the simplest option and it has no time limits, no cold starts and
no account to create.

**Windows, one click:** double-click **`Start Article to PDF.cmd`**. The
first run installs dependencies and builds the app (a few minutes), then
it opens <http://localhost:3000> in your browser. Leave the black window
open while you use it; press `Ctrl+C` there to stop.

**Any OS, from a terminal** (needs [Node.js](https://nodejs.org) 20+):

```bash
npm install
npm run build
npm start          # → http://localhost:3000
```

For development with hot reload, use `npm run dev` instead of
`build` + `start`.

---

## Put it online for free

You only need this if you want to reach the tool from your phone or
another computer. Everything below is free.

### Vercel (recommended)

1. Push this folder to a GitHub repository.
   ```bash
   git init
   git add .
   git commit -m "Article to PDF"
   gh repo create article-to-pdf --private --source=. --push
   ```
   (Or create the repo on github.com and `git push` to it.)
2. Go to <https://vercel.com/new>, sign in with GitHub, and import the
   repository.
3. Leave every setting at its default and click **Deploy**. Vercel detects
   Next.js on its own; there are no environment variables to set.
4. You get a URL like `https://article-to-pdf-yourname.vercel.app`. Open
   it on your phone and add it to the home screen if you like.

Pushing to `main` redeploys automatically.

**The one limit to know about:** Vercel's free tier stops a request after
60 seconds. Ordinary posts convert in 5–20 seconds, so this is rarely a
problem — but a very long, very image-heavy article can hit it. If that
happens, run the same link locally instead; there is no timeout there.

### Alternatives

| Host | Free tier | Notes |
| --- | --- | --- |
| **Render** | Web service, free | No request timeout, but the service sleeps after 15 min idle and takes ~30 s to wake. Build: `npm install && npm run build`, start: `npm start`. |
| **Railway / Fly.io** | Small monthly credit | No timeout, always warm while credit lasts. Same build and start commands. |
| **Your own machine + Tailscale** | Free | Run it locally and reach it from your phone over a private network. Nothing is exposed publicly. |

Any host that can run `npm run build` then `npm start` on Node 20+ will
work. There is no database, no API key and no state to configure.

---

## How it works

```
src/app/page.tsx              the single-page UI
src/app/api/convert/route.ts  POST { url } → application/pdf
src/app/api/inspect/route.ts  GET ?url=… → the parsed article as JSON (debugging)
src/lib/extractors/           URL routing + Substack and X parsers → Block[]
src/lib/extractors/x-article.ts X article full body via the public FxTwitter
                                mirror (Draft.js content → Block[]), no login needed
src/lib/pdf-generator.ts      Block[] → PDF (layout, pagination, bookmarks)
src/lib/fonts.ts              Unicode font registration + text sanitising
src/lib/image.ts              image fetch, format conversion, slicing
assets/fonts/                 bundled DejaVu TTFs (see "Fonts" below)
```

Extraction produces a normalised `Block[]` (paragraph, heading, list,
table, quote, code, image, note, divider). The PDF generator only sees
those blocks, so adding another source — Medium, Ghost — means writing one
more extractor and nothing else.

`/api/inspect` is the fastest way to tell whether a bad PDF is an
extraction problem or a rendering problem:

```bash
curl "http://localhost:3000/api/inspect?url=https://example.substack.com/p/slug" | jq .blockCounts
```

### Fonts

The PDF embeds DejaVu Sans and DejaVu Sans Mono from `assets/fonts/`.
They are committed to the repository on purpose: pdfkit's built-in fonts
use WinAnsi encoding and cannot draw Greek, arrows or geometric bullets,
and relying on system fonts makes the tool behave differently on every
machine. `next.config.ts` lists the directory in
`outputFileTracingIncludes` so it survives into production builds.

If you ever want different fonts, drop the TTFs somewhere and point
`PDF_FONT_DIR` at that directory.

---

## Troubleshooting

**"Failed to generate PDF: ENOENT … open 'Body-Bold'"**
Fixed. It meant the fonts weren't registered on the document — either
because the files didn't exist on that OS, or because registration was
cached across documents (pdfkit's font registry is per-document, so only
the first conversion after a restart worked). If it somehow reappears,
check that `assets/fonts/DejaVuSans.ttf` exists in the deployed build.

**"The article body was empty after parsing"**
The post is subscriber-only. The tool reads exactly what a logged-out
visitor sees, so paywalled posts convert only as far as the free preview.

**An X post is shorter than the original**
X's public endpoint returns only the first part of long-form posts. The
PDF says so in a note when this happens.

**Images are missing**
Some publications hotlink images that block server-side fetches. The rest
of the article still converts; only that image is skipped.
