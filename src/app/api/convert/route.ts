import { NextRequest, NextResponse } from "next/server";
import { extractArticle, ExtractionError } from "@/lib/extractors";
import { buildFilename, generatePdf } from "@/lib/pdf-generator";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120; // generous for slow Substack pages

/**
 * POST /api/convert
 * Body: { "url": "https://..." }
 * Response: application/pdf (binary)
 *
 * Errors come back as JSON with `{ error: string, code?: string }` so the
 * frontend can render a friendly message.
 */
export async function POST(req: NextRequest) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { error: "Request body must be JSON." },
      { status: 400 },
    );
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

  // --- Extract -----------------------------------------------------------
  let article;
  try {
    article = await extractArticle(url);
  } catch (err) {
    const message =
      err instanceof ExtractionError
        ? err.message
        : err instanceof Error
          ? err.message
          : "Unknown extraction error.";
    return NextResponse.json(
      { error: message, code: "EXTRACTION_FAILED" },
      { status: 422 },
    );
  }

  // --- Render PDF --------------------------------------------------------
  let pdfBuffer: Buffer;
  try {
    pdfBuffer = await generatePdf(article);
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Unknown PDF generation error.";
    return NextResponse.json(
      { error: `Failed to generate PDF: ${message}`, code: "PDF_FAILED" },
      { status: 500 },
    );
  }

  // --- Filename ----------------------------------------------------------
  const filename = buildFilename(article);
  // Encode filename for the Content-Disposition header per RFC 5987
  const filenameStar = `UTF-8''${encodeURIComponent(filename)}`;

  return new NextResponse(new Uint8Array(pdfBuffer), {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${filename.replace(/[^a-zA-Z0-9._-]/g, "_")}"; filename*=${filenameStar}`,
      "Content-Length": String(pdfBuffer.byteLength),
      "Cache-Control": "no-store",
      "X-Article-Title": encodeURIComponent(article.title),
      "X-Article-Source": article.source,
      "X-Article-Warning": article.warning
        ? encodeURIComponent(article.warning)
        : "",
    },
  });
}

/** Lightweight GET so users can sanity-check the endpoint. */
export async function GET() {
  return NextResponse.json({
    ok: true,
    service: "substack-x-to-pdf",
    usage: "POST { url: string } -> application/pdf",
  });
}
