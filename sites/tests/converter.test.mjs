import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile, readdir} from "node:fs/promises";
import {execFileSync} from "node:child_process";
import worker from "../dist/server/index.js";

const urlFor=(path)=>new URL(path,"https://app.example");
async function convert(url){return worker.fetch(new Request(urlFor("/api/extract"),{
  method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({url})
}),{});}
const articleHtml=`<!doctype html><html><head><title>Portable Greek | Substack</title><meta property="og:title" content="Portable Greek"><meta property="og:site_name" content="Substack"></head><body><article><h1 class="post-title">Portable Greek</h1><div class="available-content"><div class="body markup"><h2>Getting started</h2><p>The α and β are preserved with → and ≤.</p><table><tr><th>One</th><th>Two</th></tr><tr><td>Three</td><td>Four</td></tr></table><ul><li>One<ul><li>Nested</li></ul></li></ul></div></div></article></body></html>`;
const tweet={id_str:"2012378465664745795",text:"Article preview",user:{name:"Example",screen_name:"example"},article:{title:"Public X Article"}};
const fx={code:200,tweet:{article:{title:"Public X Article",content:{blocks:[{key:"h",type:"header-one",text:"First chapter"},{key:"p",type:"unstyled",text:"  Longer X article body",inlineStyleRanges:[{offset:2,length:6,style:"BOLD"}]}],entityMap:[]}}}};
test("hosted worker normalizes links, preserves readable blocks on both sources and bounds inputs",async()=>{
 const old=globalThis.fetch;
 const called=[];
 globalThis.fetch=async(raw)=>{const u=new URL(raw);called.push(u.href);
  if(u.hostname==="example.substack.com")return new Response(articleHtml);
  if(u.hostname==="cdn.syndication.twimg.com")return Response.json(tweet);
  if(u.hostname==="api.fxtwitter.com")return Response.json(fx);
  throw new Error("Unexpected upstream in test");
 };
 try {
  const ss=await convert("example.substack.com/p/portable-greek");
  assert.equal(ss.status,200);
  const article=await ss.json();
  assert.equal(article.title,"Portable Greek");
  assert.ok(article.blocks.some(x=>x.type==="table"));
  assert.ok(article.blocks.some(x=>x.type==="list"));
  const xx=await convert("mobile.twitter.com/example/status/2012378465664745795");
  assert.equal(xx.status,200);
  const x=await xx.json();
  assert.equal(x.title,"Public X Article");
  assert.ok(x.blocks.some(x=>x.type==="heading" && x.text==="First chapter"));
  assert.equal(x.blocks.find(x=>x.type==="paragraph").runs.find(x=>x.bold).text,"Longer");
  const count=called.length;
  for(const link of ["https://example.com/p/no", "ftp://example.substack.com/p/invalid","https://x.com/example/status/not-a-number"]){
   const r=await convert(link);assert.equal(r.status,422);
  }
  assert.equal(called.length,count);
 }finally{globalThis.fetch=old;}
});
test("browser PDF rendering handles consecutive documents, headings, links and Greek",async()=>{
 const old=globalThis.fetch;
 globalThis.fetch=async(url)=>new Response(await readFile("dist/client"+url));
 try{
  const name=(await readdir("dist/client")).find(s=>s.startsWith("pdf-generator-"));
  const {generatePdf}=await import(new URL("../dist/client/"+name,import.meta.url));
  for(const title of ["First test","Second test"]){
   const data=await generatePdf({source:"substack",sourceUrl:"https://example.substack.com/p/test",title,blocks:[
    {type:"heading",level:2,text:"Section one"},
    {type:"paragraph",text:"Read the α and β → 37 °C.",runs:[{text:"Read the α and β → 37 °C.",link:"https://example.substack.com/p/test"}]}
   ]});
   assert.equal(Buffer.from(data).subarray(0,5).toString(),"%PDF-");
   assert.ok(Buffer.from(data).includes(Buffer.from("/Outlines")));
   const words=execFileSync("pdftotext",["-","-"],{input:Buffer.from(data)}).toString();
   assert.ok(words.includes(title),words);
   assert.ok(words.includes("α and β"),words);
  }
 }finally{globalThis.fetch=old;}
});
