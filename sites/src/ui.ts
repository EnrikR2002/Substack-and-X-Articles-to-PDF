import type { ExtractedArticle } from "./extractors/types";

const get = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const form = get<HTMLFormElement>("converter");
const input = get<HTMLInputElement>("article-url");
const formatInput = get<HTMLSelectElement>("output-format");
const convert = get<HTMLButtonElement>("convert");
const pending = get("pending");
const status = get("status");
const error = get("error");
const result = get("result");
const save = get<HTMLAnchorElement>("save");
const open = get<HTMLAnchorElement>("open");
let active: AbortController | undefined;
let documentUrl: string | undefined;

function normalize(raw: string): string {
  const value = raw.trim();
  if (!value) throw new Error("Enter an article link first.");
  let url: URL;
  try { url = new URL(/^[a-z][a-z\d+.-]*:/i.test(value) ? value : `https://${value}`); }
  catch { throw new Error("That link doesn’t look complete. Paste the article’s full URL."); }
  if (url.protocol !== "https:" || url.username || url.password || url.port) {
    throw new Error("Use a public HTTPS article link.");
  }
  const host = url.hostname.toLowerCase();
  if (!(host === "substack.com" || host.endsWith(".substack.com") ||
        ["x.com", "www.x.com", "twitter.com", "www.twitter.com", "mobile.twitter.com"].includes(host))) {
    throw new Error("Use a substack.com, x.com or twitter.com article link.");
  }
  url.hash = "";
  return url.href;
}

function clearResult() {
  if (documentUrl) URL.revokeObjectURL(documentUrl);
  documentUrl = undefined;
  save.removeAttribute("href");
  open.removeAttribute("href");
  result.hidden = true;
}

function setPending(text?: string) {
  pending.hidden = !text;
  form.setAttribute("aria-busy", String(!!text));
  convert.disabled = !!text;
  manualButton.disabled = !!text;
  input.readOnly = !!text;
  formatInput.disabled = !!text;
  status.textContent = text ?? "";
}
function showError(message?: string) {
  error.hidden = !message;
  error.textContent = message ?? "";
}

const manual = get<HTMLDetailsElement>("manual");
const manualTitle = get<HTMLInputElement>("paste-title");
const manualText = get<HTMLTextAreaElement>("paste-text");
const manualButton = get<HTMLButtonElement>("paste-convert");
type OutputFormat = "pdf" | "docx";
const selectedFormat = (): OutputFormat => formatInput.value === "docx" ? "docx" : "pdf";
function updateFormatLabels() {
  const label = selectedFormat() === "docx" ? "Word" : "PDF";
  convert.textContent = `Convert to ${label}`;
  manualButton.textContent = `Make ${label} from text`;
}
formatInput.addEventListener("change", updateFormatLabels);
updateFormatLabels();
async function makeDownload(article: ExtractedArticle, job: AbortController, format: OutputFormat) {
  const isWord = format === "docx";
  const label = isWord ? "Word document" : "PDF";
  setPending(`Building your ${label}…`);
  const exporter = isWord
    ? await import("./docx-generator").then(m => ({ generate: m.generateDocx, filename: m.buildDocxFilename }))
    : await import("./pdf-generator").then(m => ({ generate: m.generatePdf, filename: m.buildFilename }));
  if (job.signal.aborted) return;
  const bytes = Uint8Array.from(await exporter.generate(article));
  if (job.signal.aborted) return;
  const signature = isWord ? [80, 75, 3, 4] : [37, 80, 68, 70, 45];
  if (bytes.length < 100 || !signature.every((byte, i) => bytes[i] === byte)) {
    throw new Error(`The converter didn’t produce a valid ${label}. Try again.`);
  }
  const filename = exporter.filename(article);
  documentUrl = URL.createObjectURL(new Blob([bytes], {
    type: isWord ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document" : "application/pdf",
  }));
  save.href = documentUrl;
  save.download = filename;
  save.textContent = isWord ? "Save Word document" : "Save PDF";
  open.hidden = get("pdf-help").hidden = isWord;
  if (!isWord) open.href = documentUrl;
  get("result-format").textContent = `${label} ready`;
  get("ready-title").textContent = article.title;
  const warning = get("result-warning");
  warning.textContent = article.warning ?? "";
  warning.hidden = !article.warning;
  result.hidden = false;
  save.focus();
}
manualButton.addEventListener("click", async () => {
  if (active) return;
  const text = manualText.value.trim();
  if (!text) { showError("Paste some text first."); manualText.focus(); return; }
  clearResult(); showError();
  const format = selectedFormat();
  const job = new AbortController(); active = job;
  try {
    const blocks: ExtractedArticle["blocks"] = text.split(/\n\s*\n/).filter(Boolean).map(p => {
      const heading = /^(#{1,4})\s+([^\n]+)$/.exec(p);
      return heading ? { type:"heading", level: heading[1].length as 1|2|3|4, text:heading[2] } : { type:"paragraph",text:p };
    });
    if (blocks.length>1000) throw new Error("This text is too long for one document. Split it into sections.");
    await makeDownload({source:"manual",sourceUrl:"",title:manualTitle.value.trim()||"Saved article",blocks}, job, format);
  } catch (e) { if(!job.signal.aborted)showError(e instanceof Error ? e.message : "Couldn’t create the document."); }
  finally { if(active===job) { active=undefined; setPending(); } }
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (active) return;
  showError();
  let url: string;
  try { url = normalize(input.value); }
  catch (e) { showError((e as Error).message); input.focus(); return; }
  clearResult();
  const format = selectedFormat();
  const job = new AbortController();
  active = job;
  let timedOut = false;
  const timer = window.setTimeout(() => { timedOut = true; job.abort(); }, 45000);
  setPending("Reading the article…");
  try {
    const response = await fetch("/api/extract", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }), signal: job.signal,
    });
    const body = await response.json().catch(() => null);
    if (!response.ok) throw new Error(typeof body?.error === "string" ? body.error
      : "The article couldn’t be read. Check whether it opens without signing in and try again.");
    if (!body || typeof body.title !== "string" || !Array.isArray(body.blocks)) {
      throw new Error("The article response was incomplete. Try again.");
    }
    window.clearTimeout(timer);
    if (job.signal.aborted) return;
    await makeDownload(body as ExtractedArticle, job, format);
  } catch (e) {
    if (active !== job) return;
    if (!job.signal.aborted || timedOut) manual.open = true;
    if (timedOut) showError("The source took too long to respond. Please try again.");
    else if (!job.signal.aborted) showError(e instanceof TypeError
      ? "The converter couldn’t connect or load. Check your connection, then try again."
      : (e instanceof Error ? e.message : "Couldn’t create the document. Please try again."));
  } finally {
    window.clearTimeout(timer);
    if (active === job) { active = undefined; setPending(); }
  }
});
get("cancel").addEventListener("click", () => {
  active?.abort();
  active = undefined;
  setPending();
  input.focus();
});
window.addEventListener("pagehide", (event) => { if (!event.persisted) clearResult(); });
