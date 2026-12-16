const MAX_HTML = 3 * 1024 * 1024;
const decoder = new TextDecoder();
export function substackHost(host: string) {
  return host === "substack.com" || host.endsWith(".substack.com");
}
export function cleanHttps(url: URL) {
  return url.protocol === "https:" && !url.username && !url.password && !url.port;
}
export function articleHost(host: string) {
  return substackHost(host) || ["cdn.syndication.twimg.com", "api.fxtwitter.com", "api.fixupx.com"].includes(host);
}
export function imageHost(host: string) {
  return host === "substackcdn.com" || host.endsWith(".substackcdn.com") ||
    ["pbs.twimg.com", "ton.twimg.com"].includes(host);
}
export async function boundedBytes(response: Response, limit: number) {
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw new Error("The source is too large to convert here.");
  }
  if (!response.body) throw new Error("The source returned no content.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const {value,done} = await reader.read();
      if (done) break;
      length += value.length;
      if (length > limit) {
        await reader.cancel();
        throw new Error("The source is too large to convert here.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}
export async function readText(response: Response, limit = MAX_HTML) {
  return decoder.decode(await boundedBytes(response, limit));
}
export async function readJson<T>(response: Response): Promise<T> {
  return JSON.parse(await readText(response)) as T;
}
async function fetchAllowlisted(raw: string, allow: (hostname:string)=>boolean, init: RequestInit, timeout: number) {
  let url = new URL(raw);
  const budget = AbortSignal.timeout(timeout);
  const signal = init.signal ? AbortSignal.any([budget, init.signal]) : budget;
  const headers = new Headers(init.headers);
  // Only forward the explicitly chosen content negotiation; never cookies or credentials.
  for (const key of [...headers.keys()]) {
    if (!["accept", "accept-language", "user-agent"].includes(key)) headers.delete(key);
  }
  for (let step=0;step<4;step++) {
    if (!cleanHttps(url) || !allow(url.hostname)) throw new Error("The source redirected outside the supported public domains.");
    const response = await fetch(url, {method:"GET", headers, redirect:"manual", signal});
    if (![301,302,303,307,308].includes(response.status)) return response;
    await response.body?.cancel();
    const location=response.headers.get("location");
    if (!location) throw new Error("The source returned an incomplete redirect.");
    url = new URL(location,url);
  }
  throw new Error("The source redirected too many times.");
}
export function sourceFetch(url:string,init:RequestInit={}) {
  return fetchAllowlisted(url,articleHost,init,12000);
}
export function mediaFetch(url:string) {
  return fetchAllowlisted(url,imageHost,{headers:{Accept:"image/avif,image/webp,image/png,image/jpeg,image/gif"}},7000);
}
