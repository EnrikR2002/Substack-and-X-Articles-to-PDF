import {
  AlignmentType, BorderStyle, Document, ExternalHyperlink, HeadingLevel, ImageRun,
  LevelFormat, Packer, Paragraph, Table, TableCell, TableRow, TextRun, WidthType,
} from "docx";
import type { ExtractedArticle, InlineRun, ListItem } from "./extractors/types";
import { createImageLoader } from "./image";

const headings = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3, HeadingLevel.HEADING_4] as const;
const safeLink = (raw?: string) => {
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? url.href : undefined;
  } catch { return undefined; }
};
const clean = (text: string) => text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "");
function inline(text: string, runs?: InlineRun[], opts: { bold?: boolean; italic?: boolean } = {}) {
  return (runs?.length ? runs : [{text}]).flatMap((r) => {
    const link = safeLink(r.link);
    return clean(r.text).replace(/\r\n?/g,"\n").split("\n").map((part, i) => {
      const run = new TextRun({
        text: part, break: i ? 1 : undefined, bold: r.bold || opts.bold,
        italics: r.italic || opts.italic, superScript: r.superscript, style: link ? "Hyperlink" : undefined,
      });
      return link ? new ExternalHyperlink({link, children:[run]}) : run;
    });
  });
}
export function buildDocxFilename(article: ExtractedArticle): string {
  const base = article.title.normalize("NFC").replace(/[<>:"/\\|?*\u0000-\u001F]/g, " ")
    .replace(/\s+/g, " ").replace(/^[. ]+|[. ]+$/g, "");
  const name = Array.from(base).slice(0, 95).join("").trim();
  return ((name && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) ? name : "article") + ".docx";
}

export async function generateDocx(article: ExtractedArticle): Promise<Uint8Array> {
  const paragraphs: (Paragraph | Table)[] = [
    new Paragraph({heading:HeadingLevel.TITLE, children:inline(article.title), keepNext:true}),
  ];
  const numbering: { reference:string; levels:Array<{
    level:number;format:typeof LevelFormat.DECIMAL;text:string;start:number;alignment:typeof AlignmentType.START;
    style:{paragraph:{indent:{left:number;hanging:number}}};
  }> }[] = [];
  const images = createImageLoader();
  const meta = [article.author || (article.authorHandle ? "@" + article.authorHandle.replace(/^@/, "") : undefined)];
  if (article.publishedAt) {
    const date = new Date(article.publishedAt);
    if (!Number.isNaN(date.valueOf())) meta.push(new Intl.DateTimeFormat("en",{dateStyle:"long",timeZone:"UTC"}).format(date));
  }
  if (article.subtitle) paragraphs.push(new Paragraph({style:"Subtitle",children:inline(article.subtitle),keepNext:true}));
  if (meta.some(Boolean)) paragraphs.push(new Paragraph({children:inline(meta.filter(Boolean).join(", "))}));
  const source = safeLink(article.sourceUrl);
  if (source) paragraphs.push(new Paragraph({children:inline("",[{text:"Original " + (article.source === "substack" ? "Substack post" : "X post"),link:source}])}));
  if (article.warning) paragraphs.push(new Paragraph({children:inline(article.warning,undefined,{italic:true})}));

  async function image(url: string, fallback?:string, caption?:string, alt?:string) {
    let value = await images.get(url);
    if (!value && fallback && fallback !== url) value = await images.get(fallback);
    if (value && value.width > 0 && value.height > 0) {
      const scale = Math.min(1, 600/value.width, 580/value.height);
      paragraphs.push(new Paragraph({alignment:AlignmentType.CENTER,children:[new ImageRun({
        type:"jpg", data:Uint8Array.from(value.buffer),
        transformation:{width:Math.max(1,Math.round(value.width*scale)),height:Math.max(1,Math.round(value.height*scale))},
        altText:{title:clean(alt || caption || "Article image"),description:clean(alt || caption || "Article image"),name:"Article image"},
      })]}));
      if (caption) paragraphs.push(new Paragraph({alignment:AlignmentType.CENTER,children:inline(caption,undefined,{italic:true})}));
    } else {
      paragraphs.push(new Paragraph({children:inline("[Image unavailable" + (caption || alt ? ": " + (caption || alt) : "") + "]",undefined,{italic:true})}));
    }
  }
  function list(items: ListItem[], ordered: boolean, depth = 0, start = 1) {
    if (!items.length) return;
    const level = Math.min(8,depth);
    let reference = "";
    if (ordered) {
      reference = "article-list-" + numbering.length;
      numbering.push({reference,levels:Array.from({length:level+1},(_,i)=>({
        level:i,format:LevelFormat.DECIMAL,text:"%"+(i+1)+".",start:i===level ? Math.max(1,Math.min(9999,Math.trunc(start)||1)) : 1,
        alignment:AlignmentType.START,style:{paragraph:{indent:{left:(i+1)*380,hanging:240}}},
      }))});
    }
    for (const item of items) {
      paragraphs.push(new Paragraph({
        children:inline(item.text,item.runs),
        ...(ordered ? {numbering:{reference,level}} : {bullet:{level}}),
      }));
      if (item.children?.length && depth < 8) list(item.children,!!item.childrenOrdered,depth+1);
    }
  }

  if (article.coverImageUrl) await image(article.coverImageUrl,undefined,undefined,"Article cover");
  for (const block of article.blocks) {
    switch (block.type) {
      case "heading":
        paragraphs.push(new Paragraph({heading:headings[block.level-1] || headings[0], children:inline(block.text,block.runs), keepNext:true}));
        break;
      case "paragraph":
        paragraphs.push(new Paragraph({children:inline(block.text,block.runs)}));
        break;
      case "quote":
        paragraphs.push(new Paragraph({children:inline(block.text,block.runs,{italic:true}),indent:{left:400,right:260},border:{left:{style:BorderStyle.SINGLE,size:4,color:"B7B7B7",space:10}}}));
        break;
      case "list":
        list(block.items,block.ordered,0,block.start);
        break;
      case "image":
        await image(block.url,block.fallbackUrl,block.caption,block.alt);
        break;
      case "code":
        paragraphs.push(new Paragraph({children:clean(block.text).replace(/\r\n?/g,"\n").split("\n").map((line,i)=>new TextRun({
          text:line.replace(/\t/g,"    "),break:i?1:undefined,font:"Consolas",size:19,
        })),indent:{left:260}}));
        break;
      case "table": {
        const rows = block.rows.filter(row=>row.cells.length);
        if (!rows.length) break;
        if (block.caption) paragraphs.push(new Paragraph({children:inline(block.caption,undefined,{italic:true}),keepNext:true}));
        const count = Math.max(...rows.map(row=>row.cells.length));
        paragraphs.push(new Table({width:{size:100,type:WidthType.PERCENTAGE},rows:rows.map((row,i)=>new TableRow({
          tableHeader:i===0 && row.cells.every(cell=>cell.header),
          children:Array.from({length:count},(_,j)=>{
            const cell=row.cells[j];
            return new TableCell({
              shading: cell?.header ? {fill:"ECECEC"} : undefined,
              children:[new Paragraph({children:inline(cell?.text || "",cell?.runs,{bold:cell?.header})})],
            });
          }),
        }))}));
        break;
      }
      case "divider":
        paragraphs.push(new Paragraph({border:{bottom:{style:BorderStyle.SINGLE,size:4,color:"B7B7B7"}},spacing:{after:140}}));
        break;
      case "note":
        paragraphs.push(new Paragraph({children:inline(block.text,undefined,{italic:true})}));
        break;
    }
  }

  const doc = new Document({
    title:clean(article.title), creator:clean(article.author || article.authorHandle || "Article to PDF"),
    numbering:{config:numbering},
    styles:{default:{document:{run:{font:"Times New Roman",size:24},paragraph:{spacing:{after:120,line:264}}}},
      paragraphStyles:[{id:"Subtitle",name:"Subtitle",basedOn:"Normal",next:"Normal",quickFormat:true,run:{size:28,color:"595959"}}]},
    sections:[{properties:{page:{margin:{top:1440,bottom:1440,left:1440,right:1440}}},children:paragraphs}],
  });
  const blob = await Packer.toBlob(doc);
  return new Uint8Array(await blob.arrayBuffer());
}

