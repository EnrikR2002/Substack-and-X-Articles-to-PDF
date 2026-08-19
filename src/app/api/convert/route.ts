import { NextRequest, NextResponse } from "next/server";
import { extractArticle, ExtractionError } from "@/lib/extractors";
import { buildFilename, generatePdf } from "@/lib/pdf-generator";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Long, image-heavy posts need every second of this: each image is
// fetched, converted and embedded before the PDF can be finished. 60s is
// also the ceiling Vercel's free tier allows, so raising it here would
// break that deployment target; self-hosted runs are not limited by it.
export const maxDuration = 60;

/**
 * POST /api/convert
 * Body: { "url": "https://…" }
 * → application/pdf, or JSON `{ error, code }` on failure.
 */
export async function POST(req: NextRequest) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Request body must be JSON." }, { status: 400 });
  }

  const url =
    typeof body === "object" && body !== null && "url" in body
      ? String((body as { url: unknown }).url).trim()
      : "";

  if (!url) {
    return NextResponse.json(
      { error: "Please provide a URL in the request body." },
      { status: 400 },
    );
  }

  // --- Extract ----------------------------------------------------------
  let article;
  try {
    article = await extractArticle(url);
  } catch (err) {
    const message =
      err instanceof ExtractionError || err instanceof Error
        ? err.message
        : "Unknown extraction error.";
    return NextResponse.json({ error: message, code: "EXTRACTION_FAILED" }, { status: 422 });
  }

  // --- Render -----------------------------------------------------------
  let pdf: Buffer;
  try {
    pdf = await generatePdf(article);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown PDF generation error.";
    console.error("[convert] PDF generation failed for", url, err);
    return NextResponse.json(
      { error: `Failed to generate PDF: ${message}`, code: "PDF_FAILED" },
      { status: 500 },
    );
  }

  const filename = buildFilename(article);
  // RFC 5987: an ASCII-safe fallback plus the real UTF-8 name.
  const asciiName = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");

  return new NextResponse(new Uint8Array(pdf), {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition":
        `attachment; filename="${asciiName}"; ` +
        `filename*=UTF-8''${encodeURIComponent(filename)}`,
      "Content-Length": String(pdf.byteLength),
      "Cache-Control": "no-store",
      "X-Article-Title": encodeURIComponent(article.title),
      "X-Article-Source": article.source,
      "X-Article-Blocks": String(article.blocks.length),
      "X-Article-Reading-Minutes": String(article.readingMinutes ?? ""),
      "X-Article-Warning": article.warning ? encodeURIComponent(article.warning) : "",
    },
  });
}

/** Lightweight GET so the endpoint can be sanity-checked in a browser. */
export async function GET() {
  return NextResponse.json({
    ok: true,
    service: "substack-x-to-pdf",
    usage: "POST { url: string } → application/pdf",
    inspect: "GET /api/inspect?url=… returns the parsed article as JSON",
  });
}
