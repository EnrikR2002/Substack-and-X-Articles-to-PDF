"use client";

import { useState, useCallback, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { Toaster } from "@/components/ui/toaster";
import { useToast } from "@/hooks/use-toast";
import {
  FileText,
  Download,
  Loader2,
  Link2,
  AlertTriangle,
  CheckCircle2,
  Newspaper,
  Twitter,
} from "lucide-react";

type Status = "idle" | "converting" | "done" | "error";

interface ConvertedResult {
  blobUrl: string;
  filename: string;
  title: string;
  source: string;
  warning?: string;
}

export default function Home() {
  const [url, setUrl] = useState("");
  const [status, setStatus] = useState<Status>("idle");
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ConvertedResult | null>(null);
  const { toast } = useToast();
  const blobUrlRef = useRef<string | null>(null);

  const revokeBlob = useCallback(() => {
    if (blobUrlRef.current) {
      URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = null;
    }
  }, []);

  const handleConvert = useCallback(async () => {
    const trimmed = url.trim();
    if (!trimmed) {
      toast({
        title: "URL is empty",
        description: "Paste a Substack or X article link first.",
        variant: "destructive",
      });
      return;
    }

    setStatus("converting");
    setError(null);
    revokeBlob();
    setResult(null);

    try {
      const res = await fetch("/api/convert", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: trimmed }),
      });

      if (!res.ok) {
        let message = `Server returned HTTP ${res.status}`;
        try {
          const data = await res.json();
          if (data?.error) message = data.error;
        } catch {
          /* ignore JSON parse failure */
        }
        throw new Error(message);
      }

      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      blobUrlRef.current = blobUrl;

      const titleHeader = res.headers.get("X-Article-Title") || "";
      const sourceHeader = res.headers.get("X-Article-Source") || "unknown";
      const warningHeader = res.headers.get("X-Article-Warning") || "";

      let title = "Article";
      try {
        title = titleHeader ? decodeURIComponent(titleHeader) : "Article";
      } catch {
        /* ignore */
      }

      // Derive filename from Content-Disposition
      const cd = res.headers.get("Content-Disposition") || "";
      const match = cd.match(/filename\*=UTF-8''([^;]+)/i);
      let filename = "article.pdf";
      if (match) {
        try {
          filename = decodeURIComponent(match[1]);
        } catch {
          /* ignore */
        }
      } else {
        const plainMatch = cd.match(/filename="([^"]+)"/i);
        if (plainMatch) filename = plainMatch[1];
      }

      let warning: string | undefined;
      if (warningHeader) {
        try {
          warning = decodeURIComponent(warningHeader);
        } catch {
          /* ignore */
        }
      }

      setResult({
        blobUrl,
        filename,
        title,
        source: sourceHeader,
        warning,
      });
      setStatus("done");
      toast({
        title: "PDF ready",
        description: "Click the download button to save it.",
      });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Something went wrong.";
      setError(message);
      setStatus("error");
      toast({
        title: "Conversion failed",
        description: message,
        variant: "destructive",
      });
    }
  }, [url, revokeBlob, toast]);

  const handleDownload = useCallback(() => {
    if (!result) return;
    const a = document.createElement("a");
    a.href = result.blobUrl;
    a.download = result.filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }, [result]);

  const handleReset = useCallback(() => {
    setStatus("idle");
    setError(null);
    setResult(null);
    revokeBlob();
    setUrl("");
  }, [revokeBlob]);

  const isXUrl = /^https?:\/\/(x|twitter)\.com\/.+/i.test(url.trim());
  const isSubstackUrl =
    /^https?:\/\/([a-z0-9-]+\.substack\.com\/p\/|substack\.com\/@[^/]+\/p-\d+|[^/]+\/p\/)/i.test(
      url.trim(),
    );

  return (
    <div className="min-h-screen flex flex-col bg-gradient-to-b from-stone-50 to-stone-100 dark:from-stone-950 dark:to-stone-900">
      <Toaster />
      <header className="border-b border-stone-200 dark:border-stone-800 bg-white/70 dark:bg-stone-950/70 backdrop-blur-sm">
        <div className="max-w-5xl mx-auto px-6 py-5 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-stone-900 dark:bg-stone-100 flex items-center justify-center">
              <FileText className="w-5 h-5 text-stone-50 dark:text-stone-900" />
            </div>
            <div>
              <h1 className="text-lg font-semibold tracking-tight text-stone-900 dark:text-stone-100">
                Article → PDF
              </h1>
              <p className="text-xs text-stone-500 dark:text-stone-400">
                Save Substack &amp; X posts as readable PDFs
              </p>
            </div>
          </div>
          <div className="hidden sm:flex items-center gap-2">
            <Badge variant="secondary" className="gap-1">
              <Newspaper className="w-3 h-3" /> Substack
            </Badge>
            <Badge variant="secondary" className="gap-1">
              <Twitter className="w-3 h-3" /> X / Twitter
            </Badge>
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-3xl w-full mx-auto px-6 py-12">
        <section className="space-y-3 mb-8">
          <h2 className="text-3xl font-bold tracking-tight text-stone-900 dark:text-stone-100 sm:text-4xl">
            Turn any article into a PDF
          </h2>
          <p className="text-stone-600 dark:text-stone-400 text-base leading-relaxed">
            Paste a link to a Substack post or an X (Twitter) tweet below. The
            tool fetches the article, extracts every paragraph and image in
            reading order, and renders a clean, paginated PDF you can download
            and read offline.
          </p>
        </section>

        <Card className="border-stone-200 dark:border-stone-800 shadow-sm">
          <CardContent className="p-6 space-y-4">
            <div className="space-y-2">
              <label
                htmlFor="url-input"
                className="text-sm font-medium text-stone-700 dark:text-stone-300"
              >
                Article URL
              </label>
              <div className="flex flex-col sm:flex-row gap-2">
                <div className="relative flex-1">
                  <Link2 className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-stone-400" />
                  <Input
                    id="url-input"
                    type="url"
                    inputMode="url"
                    placeholder="https://astralcodexten.substack.com/p/..."
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && status !== "converting") {
                        handleConvert();
                      }
                    }}
                    disabled={status === "converting"}
                    className="pl-9 h-11 text-base"
                    autoComplete="off"
                    spellCheck={false}
                  />
                </div>
                <Button
                  onClick={handleConvert}
                  disabled={status === "converting" || !url.trim()}
                  className="h-11 px-6 bg-stone-900 hover:bg-stone-800 dark:bg-stone-100 dark:hover:bg-stone-200 dark:text-stone-900"
                  size="lg"
                >
                  {status === "converting" ? (
                    <>
                      <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                      Converting…
                    </>
                  ) : (
                    <>
                      <FileText className="w-4 h-4 mr-2" />
                      Convert to PDF
                    </>
                  )}
                </Button>
              </div>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                {url.trim() && (
                  <>
                    {isSubstackUrl && (
                      <Badge
                        variant="outline"
                        className="bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-900"
                      >
                        <Newspaper className="w-3 h-3 mr-1" />
                        Detected: Substack
                      </Badge>
                    )}
                    {isXUrl && (
                      <Badge
                        variant="outline"
                        className="bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/40 dark:text-sky-300 dark:border-sky-900"
                      >
                        <Twitter className="w-3 h-3 mr-1" />
                        Detected: X / Twitter
                      </Badge>
                    )}
                    {!isSubstackUrl && !isXUrl && (
                      <Badge
                        variant="outline"
                        className="bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-900"
                      >
                        <AlertTriangle className="w-3 h-3 mr-1" />
                        Unsupported URL
                      </Badge>
                    )}
                  </>
                )}
              </div>
            </div>

            {status === "error" && error && (
              <div className="flex items-start gap-3 p-4 rounded-md bg-rose-50 border border-rose-200 dark:bg-rose-950/40 dark:border-rose-900">
                <AlertTriangle className="w-5 h-5 text-rose-600 dark:text-rose-400 flex-shrink-0 mt-0.5" />
                <div className="space-y-1 text-sm">
                  <p className="font-semibold text-rose-900 dark:text-rose-200">
                    Conversion failed
                  </p>
                  <p className="text-rose-700 dark:text-rose-300">{error}</p>
                </div>
              </div>
            )}

            {status === "done" && result && (
              <div className="space-y-4">
                <div className="flex items-start gap-3 p-4 rounded-md bg-emerald-50 border border-emerald-200 dark:bg-emerald-950/40 dark:border-emerald-900">
                  <CheckCircle2 className="w-5 h-5 text-emerald-600 dark:text-emerald-400 flex-shrink-0 mt-0.5" />
                  <div className="space-y-1 text-sm flex-1 min-w-0">
                    <p className="font-semibold text-emerald-900 dark:text-emerald-200">
                      PDF ready to download
                    </p>
                    <p className="text-emerald-700 dark:text-emerald-300 truncate">
                      {result.title}
                    </p>
                  </div>
                </div>

                {result.warning && (
                  <div className="flex items-start gap-3 p-4 rounded-md bg-amber-50 border border-amber-200 dark:bg-amber-950/40 dark:border-amber-900">
                    <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-amber-400 flex-shrink-0 mt-0.5" />
                    <div className="space-y-1 text-sm">
                      <p className="font-semibold text-amber-900 dark:text-amber-200">
                        Note
                      </p>
                      <p className="text-amber-700 dark:text-amber-300">
                        {result.warning}
                      </p>
                    </div>
                  </div>
                )}

                <div className="flex flex-col sm:flex-row gap-2">
                  <Button
                    onClick={handleDownload}
                    className="flex-1 h-11 bg-stone-900 hover:bg-stone-800 dark:bg-stone-100 dark:hover:bg-stone-200 dark:text-stone-900"
                    size="lg"
                  >
                    <Download className="w-4 h-4 mr-2" />
                    Download PDF
                  </Button>
                  <Button
                    onClick={handleReset}
                    variant="outline"
                    className="h-11"
                    size="lg"
                  >
                    Convert another
                  </Button>
                </div>
              </div>
            )}

            <Separator className="my-2" />

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs text-stone-500 dark:text-stone-400">
              <div className="flex items-start gap-2">
                <div className="w-1.5 h-1.5 rounded-full bg-stone-400 mt-1.5 flex-shrink-0" />
                <p>
                  <strong className="text-stone-700 dark:text-stone-300">
                    Substack:
                  </strong>{" "}
                  Full article text, headings, lists, quotes, and embedded
                  images.
                </p>
              </div>
              <div className="flex items-start gap-2">
                <div className="w-1.5 h-1.5 rounded-full bg-stone-400 mt-1.5 flex-shrink-0" />
                <p>
                  <strong className="text-stone-700 dark:text-stone-300">
                    X / Twitter:
                  </strong>{" "}
                  Tweet text + media. For X articles, the preview and cover are
                  extracted.
                </p>
              </div>
              <div className="flex items-start gap-2">
                <div className="w-1.5 h-1.5 rounded-full bg-stone-400 mt-1.5 flex-shrink-0" />
                <p>
                  <strong className="text-stone-700 dark:text-stone-300">
                    Private:
                  </strong>{" "}
                  All processing happens server-side. Nothing is stored.
                </p>
              </div>
            </div>
          </CardContent>
        </Card>

        <section className="mt-12 space-y-4">
          <h3 className="text-lg font-semibold text-stone-900 dark:text-stone-100">
            How it works
          </h3>
          <ol className="space-y-3 text-sm text-stone-600 dark:text-stone-400">
            <li className="flex gap-3">
              <span className="flex-shrink-0 w-6 h-6 rounded-full bg-stone-200 dark:bg-stone-800 text-stone-700 dark:text-stone-300 flex items-center justify-center text-xs font-semibold">
                1
              </span>
              <p className="leading-relaxed">
                You paste a URL. The server detects whether it&apos;s a
                Substack post (by URL pattern or by sniffing the page HTML) or
                an X / Twitter link.
              </p>
            </li>
            <li className="flex gap-3">
              <span className="flex-shrink-0 w-6 h-6 rounded-full bg-stone-200 dark:bg-stone-800 text-stone-700 dark:text-stone-300 flex items-center justify-center text-xs font-semibold">
                2
              </span>
              <p className="leading-relaxed">
                For Substack, the article HTML is fetched and parsed with
                cheerio, preserving paragraphs, headings, blockquotes, lists,
                code blocks, and captioned images in reading order.
              </p>
            </li>
            <li className="flex gap-3">
              <span className="flex-shrink-0 w-6 h-6 rounded-full bg-stone-200 dark:bg-stone-800 text-stone-700 dark:text-stone-300 flex items-center justify-center text-xs font-semibold">
                3
              </span>
              <p className="leading-relaxed">
                For X / Twitter, the public syndication API is used to retrieve
                tweet data including media URLs, alt text, and (when present)
                the linked X article&apos;s title, cover image, and preview
                text.
              </p>
            </li>
            <li className="flex gap-3">
              <span className="flex-shrink-0 w-6 h-6 rounded-full bg-stone-200 dark:bg-stone-800 text-stone-700 dark:text-stone-300 flex items-center justify-center text-xs font-semibold">
                4
              </span>
              <p className="leading-relaxed">
                The normalized content is rendered to a paginated PDF with
                pdfkit — every image is fetched, decoded, and embedded as a
                binary stream so the PDF stays readable offline.
              </p>
            </li>
          </ol>
        </section>
      </main>

      <footer className="border-t border-stone-200 dark:border-stone-800 bg-white/50 dark:bg-stone-950/50">
        <div className="max-w-5xl mx-auto px-6 py-4 text-xs text-stone-500 dark:text-stone-400 flex flex-col sm:flex-row items-center justify-between gap-2">
          <p>Renders text + images locally. No data is stored or sent to third parties.</p>
          <p>Built with Next.js, pdfkit &amp; cheerio.</p>
        </div>
      </footer>
    </div>
  );
}
