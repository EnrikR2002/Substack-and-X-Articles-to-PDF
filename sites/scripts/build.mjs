import { build } from "esbuild";
import { cp, mkdir, rm, writeFile } from "node:fs/promises";
await rm("dist", { recursive:true, force:true });
await mkdir("dist/server", {recursive:true});
await mkdir("dist/.openai", {recursive:true});
await cp("public","dist/client",{recursive:true});
await cp(".openai/hosting.json","dist/.openai/hosting.json");
await build({entryPoints:["src/worker.ts"],bundle:true,platform:"browser",target:"es2022",format:"esm",outfile:"dist/server/index.js",minify:true,legalComments:"inline"});
await build({entryPoints:["src/ui.ts"],bundle:true,platform:"browser",target:"es2022",format:"esm",splitting:true,outdir:"dist/client",minify:true,legalComments:"inline"});
await writeFile("dist/server/wrangler.json", JSON.stringify({
  name:"enrik-article-to-pdf",main:"index.js",compatibility_date:"2026-05-15",
  assets:{directory:"../client",binding:"ASSETS",run_worker_first:["/api/*"]},no_bundle:true,
}));
