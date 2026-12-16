import { extractArticle, ExtractionError } from "./extractors";
import { boundedBytes, mediaFetch, readText } from "./remote";
const json = (data: unknown, status = 200) => Response.json(data, {
  status, headers: {"cache-control":"no-store", "x-content-type-options":"nosniff"},
});
const safeImageMime = new Set(["image/png","image/jpeg","image/webp","image/gif","image/avif"]);
export default {
  async fetch(request: Request, env: { ASSETS?: { fetch(request:Request):Promise<Response> } }) {
    const url = new URL(request.url);
    if (url.pathname === "/api/extract") {
      if (request.method !== "POST") return json({error:"Use the converter form to submit a link."},405);
      const origin = request.headers.get("origin");
      if ((origin && origin !== url.origin) || request.headers.get("sec-fetch-site") === "cross-site") {
        return json({error:"Open the converter directly to submit a link."},403);
      }
      if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) {
        return json({error:"Submit a Substack or X article link."},415);
      }
      let input: any;
      try { input = JSON.parse(await readText(new Response(request.body),4096)); }
      catch { return json({error:"Provide a single valid article link."},400); }
      if (typeof input?.url!=="string" || input.url.length>2048) return json({error:"Provide a single valid article link."},400);
      try {
        const article=await extractArticle(input.url);
        if (!article.blocks.length) return json({error:"No readable content was available from this post."},422);
        if (article.blocks.length>1000) return json({error:"This article is too long for the hosted converter. Try the desktop version."},422);
        const serialized=JSON.stringify(article);
        if (serialized.length>1500000) return json({error:"This article is too large for the hosted converter. Try the desktop version."},422);
        return new Response(serialized,{headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff"}});
      } catch (error) {
        if (error instanceof ExtractionError) return json({error:error.message},422);
        console.warn("article extraction failed",error instanceof Error?error.name:"unknown");
        return json({error:"The source didn’t respond in a usable format. Try again or open the original post."},502);
      }
    }
    if(url.pathname==="/api/image") {
      const raw=url.searchParams.get("url");
      if(request.method!=="GET" || !raw || raw.length>2048 || request.headers.get("sec-fetch-site")==="cross-site") return new Response(null,{status:400});
      try {
        const response=await mediaFetch(raw);
        const type=response.headers.get("content-type")?.split(";")[0].toLowerCase()??"";
        if(!response.ok || !safeImageMime.has(type)) {await response.body?.cancel();return new Response(null,{status:404});}
        const bytes=await boundedBytes(response,4*1024*1024);
        return new Response(bytes,{headers:{"content-type":type,"cache-control":"private, max-age=900","x-content-type-options":"nosniff","cross-origin-resource-policy":"same-origin"}});
      } catch {return new Response(null,{status:404});}
    }
    if(url.pathname.startsWith("/api/"))return json({error:"Not found."},404);
    return env.ASSETS?.fetch(request) ?? new Response("Not found",{status:404});
  }
};
