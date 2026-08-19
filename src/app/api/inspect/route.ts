import { NextRequest, NextResponse } from "next/server";
import { extractArticle, ExtractionError } from "@/lib/extractors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * GET /api/inspect?url=…
 *
 * Returns the extracted article structure as JSON instead of a PDF.
 * Purely a debugging aid: when a PDF comes out looking wrong it's much
 * quicker to see whether the fault is in extraction (this endpoint) or
 * in rendering (the PDF itself).
 */
export async function GET(req: NextRequest) {
  const url = req.nextUrl.searchParams.get("url")?.trim();
  if (!url) {
    return NextResponse.json({ error: "Pass ?url=<article url>" }, { status: 400 });
  }

  try {
    const article = await extractArticle(url);
    const counts: Record<string, number> = {};
    for (const block of article.blocks) {
      counts[block.type] = (counts[block.type] ?? 0) + 1;
    }
    return NextResponse.json({ ...article, blockCounts: counts });
  } catch (err) {
    const message =
      err instanceof ExtractionError || err instanceof Error
        ? err.message
        : "Unknown extraction error.";
    return NextResponse.json({ error: message }, { status: 422 });
  }
}
