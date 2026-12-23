import {test} from "node:test";
import assert from "node:assert/strict";
import worker from "../dist/server/index.js";

async function convertPost(post){
 const old=globalThis.fetch;
 globalThis.fetch=async()=>Response.json({id_str:"2012378465664745795",user:{name:"Example",screen_name:"example"},...post});
 try{
  const r=await worker.fetch(new Request("https://app.example/api/extract",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({url:"https://x.com/example/status/2012378465664745795"})}),{});
  assert.equal(r.status,200);
  return (await r.json()).blocks.filter(b=>b.type==="paragraph").map(b=>b.text).join("\n\n");
 }finally{globalThis.fetch=old;}
}
test("X post text keeps its last characters when the post has emoji",async()=>{
 const said="Big news 🚀🔥🎉 we ship today";
 // X counts each emoji as one character and adds the media link after the range.
 const text=await convertPost({text:said+" https://t.co/abc",display_text_range:[0,Array.from(said).length]});
 assert.equal(text,said);
});
test("X post text shows & < > as typed",async()=>{
 const raw="Q&amp;A: is 2 &lt; 3 &gt; 1? Write &amp;lt; for a bracket";
 assert.equal(await convertPost({text:raw,display_text_range:[0,raw.length]}),"Q&A: is 2 < 3 > 1? Write &lt; for a bracket");
});
test("a long X note is not cut to the length of its short text",async()=>{
 const short="The start of a long post",long=short+" and everything that comes after it.";
 assert.equal(await convertPost({text:short,display_text_range:[0,short.length],note_tweet:{text:long}}),long);
});
