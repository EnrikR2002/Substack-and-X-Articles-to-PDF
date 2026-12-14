"use client";

import { useState, useCallback, useRef, useEffect } from "react";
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
  readingMinutes?: string;
  warning?: string;
}

/** Rough client-side check so we can label the pasted link. Deliberately
 *  permissive — custom Substack domains are only detectable server-side. */
function detectSource(raw: string): "x" | "substack" | "maybe" | null {
  const url = raw.trim();
  if (!url) return null;
  if (/^https?:\/\/(www\.|mobile\.)?(x|twitter)\.com\/.+/i.test(url)) return "x";
  if (/^https?:\/\/([a-z0-9-]+\.)?substack\.com\//i.test(url)) return "substack";
  if (/^https?:\/\/[^/]+\/p\/[^/]+/i.test(url)) return "substack";
  if (/^https?:\/\/.+/i.test(url)) return "maybe";
  return null;
}

export default function Home() {
  const [url, setUrl] = useState("");
  const [status, setStatus] = useState<Status>("idle");
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ConvertedResult | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const { toast } = useToast();
  const blobUrlRef = useRef<string | null>(null);

  // A long post with a dozen images genuinely takes a minute; showing the
  // clock stops the wait from looking like a hang.
  useEffect(() => {
    if (status !== "converting") return;
    const started = Date.now();
    const id = setInterval(() => setElapsed(Math.round((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(id);
  }, [status]);

  const revokeBlob = useCallback(() => {
    if (blobUrlRef.current) {
      URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = null;
    }
  }, []);

  useEffect(() => revokeBlob, [revokeBlob]);

  useEffect(() => {
    const heartbeat = () => {
      void fetch("/api/heartbeat", { method: "POST", keepalive: true }).catch(() => { });
    };

    heartbeat();
    const id = window.setInterval(heartbeat, 20_000);
    return () => window.clearInterval(id);
  }, []);

  const handleConvert = useCallback(async () => {
    const trimmed = url.trim();
    if (!trimmed) {
      toast({
        title: "URL is empty",
        description: "Paste a Substack or X link first.",
        variant: "destructive",
      });
      return;
    }

    setStatus("converting");
    setElapsed(0);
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
          /* not JSON — keep the status-code message */
        }
        throw new Error(message);
      }

      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      blobUrlRef.current = blobUrl;

      const decode = (value: string | null) => {
        if (!value) return undefined;
        try {
          return decodeURIComponent(value);
        } catch {
          return value;
        }
      };

      const cd = res.headers.get("Content-Disposition") || "";
      const starMatch = cd.match(/filename\*=UTF-8''([^;]+)/i);
      const plainMatch = cd.match(/filename="([^"]+)"/i);
      const filename =
        decode(starMatch?.[1] ?? null) || plainMatch?.[1] || "article.pdf";

      const converted: ConvertedResult = {
        blobUrl,
        filename,
        title: decode(res.headers.get("X-Article-Title")) || "Article",
        source: res.headers.get("X-Article-Source") || "unknown",
        readingMinutes: res.headers.get("X-Article-Reading-Minutes") || undefined,
        warning: decode(res.headers.get("X-Article-Warning")),
      };

      setResult(converted);
      setStatus("done");

      // Hand the file over straight away — the button below stays for a
      // second copy.
      const link = document.createElement("a");
      link.href = blobUrl;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();

      toast({ title: "PDF ready", description: converted.filename });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Something went wrong.";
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
    const link = document.createElement("a");
    link.href = result.blobUrl;
    link.download = result.filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
  }, [result]);

  const handleReset = useCallback(() => {
    setStatus("idle");
    setError(null);
    setResult(null);
    revokeBlob();
    setUrl("");
  }, [revokeBlob]);

  const detected = detectSource(url);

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
            Paste a link to a Substack post or an X thread. The tool pulls the
            full text, keeps headings, nested bullets, tables, footnotes, links
            and images in reading order, and renders a bookmarked PDF you can
            read offline.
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
                    placeholder="https://example.substack.com/p/…"
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && status !== "converting") handleConvert();
                    }}
                    disabled={status === "converting"}
                    className="pl-9 h-11 text-base"
                    autoComplete="off"
                    spellCheck={false}
                    autoFocus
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
                      Converting{elapsed > 2 ? ` · ${elapsed}s` : "…"}
                    </>
                  ) : (
                    <>
                      <FileText className="w-4 h-4 mr-2" />
                      Convert to PDF
                    </>
                  )}
                </Button>
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-1 min-h-6">
                {detected === "substack" && (
                  <Badge
                    variant="outline"
                    className="bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-900"
                  >
                    <Newspaper className="w-3 h-3 mr-1" /> Substack
                  </Badge>
                )}
                {detected === "x" && (
                  <Badge
                    variant="outline"
                    className="bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/40 dark:text-sky-300 dark:border-sky-900"
                  >
                    <Twitter className="w-3 h-3 mr-1" /> X / Twitter
                  </Badge>
                )}
                {detected === "maybe" && (
                  <Badge variant="outline" className="text-stone-600 dark:text-stone-300">
                    Will try as a custom-domain Substack
                  </Badge>
                )}
              </div>

              {status === "converting" && (
                <p className="text-xs text-stone-500 dark:text-stone-400">
                  Long posts with many images can take a minute — every image is
                  downloaded, converted and embedded before the PDF is finished.
                </p>
              )}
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
                      Downloaded
                    </p>
                    <p className="text-emerald-700 dark:text-emerald-300 truncate">
                      {result.title}
                      {result.readingMinutes ? ` · ${result.readingMinutes} min read` : ""}
                    </p>
                  </div>
                </div>

                {result.warning && (
                  <div className="flex items-start gap-3 p-4 rounded-md bg-amber-50 border border-amber-200 dark:bg-amber-950/40 dark:border-amber-900">
                    <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-amber-400 flex-shrink-0 mt-0.5" />
                    <div className="space-y-1 text-sm">
                      <p className="font-semibold text-amber-900 dark:text-amber-200">Note</p>
                      <p className="text-amber-700 dark:text-amber-300">{result.warning}</p>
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
                    Download again
                  </Button>
                  <Button onClick={handleReset} variant="outline" className="h-11" size="lg">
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
                  <strong className="text-stone-700 dark:text-stone-300">Substack:</strong> full
                  text, headings, nested lists, tables, quotes, footnotes and images.
                </p>
              </div>
              <div className="flex items-start gap-2">
                <div className="w-1.5 h-1.5 rounded-full bg-stone-400 mt-1.5 flex-shrink-0" />
                <p>
                  <strong className="text-stone-700 dark:text-stone-300">X / Twitter:</strong> post
                  text, quoted posts and media. X articles include the full text, cover and images.
                </p>
              </div>
              <div className="flex items-start gap-2">
                <div className="w-1.5 h-1.5 rounded-full bg-stone-400 mt-1.5 flex-shrink-0" />
                <p>
                  <strong className="text-stone-700 dark:text-stone-300">Private:</strong>{" "}
                  everything happens on the server that serves this page. Nothing is stored.
                </p>
              </div>
            </div>
          </CardContent>
        </Card>

        <section className="mt-12 space-y-4">
          <h3 className="text-lg font-semibold text-stone-900 dark:text-stone-100">
            Which links work
          </h3>
          <ul className="space-y-2 text-sm text-stone-600 dark:text-stone-400">
            {[
              "https://example.substack.com/p/post-slug",
              "https://substack.com/@handle/p-123456789",
              "https://substack.com/home/post/p-123456789",
              "https://open.substack.com/pub/name/p/post-slug",
              "https://www.custom-domain.com/p/post-slug",
              "https://x.com/user/status/1234567890",
            ].map((example) => (
              <li key={example} className="flex gap-2 items-start">
                <span className="text-stone-400 mt-0.5">•</span>
                <code className="font-mono text-xs bg-stone-200/60 dark:bg-stone-800 px-1.5 py-0.5 rounded break-all">
                  {example}
                </code>
              </li>
            ))}
          </ul>
          <p className="text-sm text-stone-500 dark:text-stone-400">
            Subscriber-only posts can only be converted up to the paywall — the
            tool reads what a logged-out visitor can see.
          </p>
        </section>
      </main>

      <footer className="border-t border-stone-200 dark:border-stone-800 bg-white/50 dark:bg-stone-950/50">
        <div className="max-w-5xl mx-auto px-6 py-4 text-xs text-stone-500 dark:text-stone-400 flex flex-col sm:flex-row items-center justify-between gap-2">
          <p>Renders text and images server-side. Nothing is stored or sent anywhere else.</p>
          <p>Next.js · pdfkit · cheerio · sharp</p>
        </div>
      </footer>
    </div>
  );
}
