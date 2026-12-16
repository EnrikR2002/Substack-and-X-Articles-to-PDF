import { Buffer } from "buffer";
export interface PreparedImage { buffer: Buffer; width:number; height:number }
async function decode(blob:Blob) {
  if (typeof createImageBitmap === "function") return createImageBitmap(blob);
  const objectUrl=URL.createObjectURL(blob);
  try {const img=new Image();img.src=objectUrl;await img.decode();return img;}
  finally { URL.revokeObjectURL(objectUrl); }
}
function surface(width:number,height:number) {
  const c=document.createElement("canvas");c.width=width;c.height=height;
  const ctx=c.getContext("2d",{alpha:false});
  if(!ctx)throw new Error("Could not open image renderer");
  ctx.fillStyle="#fff";ctx.fillRect(0,0,width,height);
  return {c,ctx};
}
async function jpeg(canvas:HTMLCanvasElement) {
  const blob=await new Promise<Blob|null>(resolve=>canvas.toBlob(resolve,"image/jpeg",0.88));
  if(!blob)throw new Error("Could not convert image");
  return Buffer.from(await blob.arrayBuffer());
}
function dispose(img:ImageBitmap|HTMLImageElement) {if("close" in img)img.close();}
async function load(url:string): Promise<PreparedImage|null> {
  const input=new URL(url);
  if(input.protocol!=="https:" || input.username || input.password || input.port)return null;
  const response=await fetch("/api/image?"+new URLSearchParams({url:input.href}),{signal:AbortSignal.timeout(8000)});
  if(!response.ok)return null;
  const img=await decode(await response.blob());
  try {
    if(!img.width || !img.height)return null;
    const ratio=Math.min(1,1400/img.width,11000/img.height,Math.sqrt(12_000_000/(img.width*img.height)));
    const width=Math.max(1,Math.round(img.width*ratio)),height=Math.max(1,Math.round(img.height*ratio));
    const {c,ctx}=surface(width,height);
    ctx.drawImage(img,0,0,width,height);
    const buffer=await jpeg(c);c.width=0;
    return {buffer,width,height};
  } finally {dispose(img);}
}
export async function sliceVertically(image:PreparedImage,count:number):Promise<PreparedImage[]|null> {
  if(count<2)return null;
  count=Math.min(count,36);
  const img=await decode(new Blob([Uint8Array.from(image.buffer)],{type:"image/jpeg"}));
  const out:PreparedImage[]=[];
  try {
    const band=Math.ceil(image.height/count), overlap=Math.round(band/40);
    for(let i=0;i<count;i++){
      const top=Math.max(0,i*band-(i>0?overlap:0));
      const height=Math.min(band+(i>0?overlap:0),image.height-top);
      if(height<=0)break;
      const {c,ctx}=surface(image.width,height);
      ctx.drawImage(img,0,top,image.width,height,0,0,image.width,height);
      const buffer=await jpeg(c);c.width=0;
      out.push({buffer,width:image.width,height});
    }
    return out.length?out:null;
  } finally {dispose(img);}
}
export function createImageLoader(){
  const entries=new Map<string,Promise<PreparedImage|null>>();
  return {get(url:string) {
    const hit=entries.get(url); if(hit)return hit;
    if(entries.size>=60)return Promise.resolve(null);
    const next=load(url).catch(()=>null);
    entries.set(url,next);return next;
  },get size(){return entries.size;}};
}
export type ImageLoader = ReturnType<typeof createImageLoader>;
