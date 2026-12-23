import {test} from "node:test";
import assert from "node:assert/strict";
import {readdir, writeFile, mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {execFileSync} from "node:child_process";
const demo = {
  source:"substack", sourceUrl:"https://example.substack.com/p/word", title:"Editable Article", subtitle:"A line under the title",
  author:"Example Author",
  blocks:[
    {type:"heading",level:2,text:"Section one"},
    {type:"paragraph",text:"The α and β symbols", runs:[{text:"The α and β symbols",bold:true,link:"https://example.substack.com/p/word"}]},
    {type:"list",ordered:true,items:[{text:"First item",depth:0},{text:"Nested item",depth:1}]},
    {type:"table",rows:[{cells:[{text:"Header",header:true},{text:"Value",header:true}]},{cells:[{text:"Measure"},{text:"37 °C"}]}]},
    {type:"code",text:"  function test() {\n    return 1;\n  }"}
  ]
};
test("Word download is editable OOXML with styles, links, lists and a real table",async()=>{
  const chunk=(await readdir("dist/client")).find(s=>s.startsWith("docx-generator-"));
  assert.ok(chunk,"Word browser chunk must be built");
  const {generateDocx,buildDocxFilename}=await import(new URL("../dist/client/"+chunk,import.meta.url));
  assert.match(buildDocxFilename(demo),/\.docx$/i);
  const bytes=await generateDocx(demo);
  assert.deepEqual(Array.from(bytes.slice(0,4)),[0x50,0x4b,0x03,0x04]);
  const dir=await mkdtemp(join(tmpdir(),"article-word-"));
  const path=join(dir,"test.docx");
  try {
    await writeFile(path,bytes);
    const read=(name)=>execFileSync("unzip",["-p",path,name]).toString();
    const doc=read("word/document.xml");
    const rel=read("word/_rels/document.xml.rels");
    assert.match(read("[[]Content_Types].xml"),/wordprocessingml\.document\.main\+xml/);
    for(const needle of ["Editable Article","Section one","α and β","37 °C","<w:tbl>","<w:numPr>","function test()","<w:hyperlink","Heading2"]) assert.ok(doc.includes(needle),needle);
    assert.match(doc,/<w:pStyle w:val="Subtitle"\/>.*?A line under the title/);
    assert.match(read("word/styles.xml"),/w:styleId="Subtitle"/);
    assert.match(rel,/https:\/\/example\.substack\.com\/p\/word/);
    if(process.env.ARTICLE_DOCX_SAMPLE)await writeFile(process.env.ARTICLE_DOCX_SAMPLE,bytes);
  } finally {await rm(dir,{recursive:true,force:true});}
});
