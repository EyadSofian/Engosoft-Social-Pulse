import { CAROUSEL_LIMITS, supportsStory } from '../../src/domain/calendar-post.js';
import { fitsInstagram } from '../../src/domain/upload-carousel.js';
import { creativeImageUrls } from '../../src/domain/output-presets.js';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { access, mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
import sharp from 'sharp';
import { db, defineSchema, defineColumn, defineMigration } from '../db.js';
import { withStorage, MiB } from '../storage.js';
import { mediaDir } from '../paths.js';
import type { StoredContent } from '../workspace.js';
import type { Media, PublishInput, SocialProvider } from './types.js';
import { preparePublishingImage } from './image-preparation.js';

defineSchema(`CREATE TABLE IF NOT EXISTS social_media (id TEXT PRIMARY KEY,content_id TEXT NOT NULL,path TEXT NOT NULL,metadata_json TEXT NOT NULL,created_at TEXT NOT NULL);`);
defineColumn('social_media','storage_state',"TEXT NOT NULL DEFAULT 'active'");
defineColumn('social_media','quarantined_at','TEXT');
defineColumn('social_media','pinned','INTEGER NOT NULL DEFAULT 0');
defineColumn('social_media','source_hash','TEXT');
defineMigration(()=>db.exec('CREATE INDEX IF NOT EXISTS social_media_content_source ON social_media(content_id,source_hash)'));
export interface PreparedMedia extends Media { file:string; id:string }
/** Inspect MP4 box metadata on the server. Other video containers are refused. */
export function inspectMP4(b:Buffer) {
 let duration=0,width=0,height=0;
 function boxes(start:number,end:number) {
  for(let at=start;at+8<=end;) {
   let size=b.readUInt32BE(at),head=8;const type=b.toString('ascii',at+4,at+8);
   if(size===1){if(at+16>end)return;size=Number(b.readBigUInt64BE(at+8));head=16;}
   if(size===0)size=end-at;if(size<head||at+size>end)return;
   const p=at+head;
   if(type==='moov'||type==='trak'||type==='mdia')boxes(p,at+size);
   if(type==='mvhd'&&p+32<at+size) {const v=b[p],scale=b.readUInt32BE(p+(v===1?20:12));const ticks=v===1?Number(b.readBigUInt64BE(p+24)):b.readUInt32BE(p+16);if(scale)duration=ticks/scale;}
   if(type==='tkhd'&&size>=84) {width=Math.max(width,b.readUInt32BE(at+size-8)/65536);height=Math.max(height,b.readUInt32BE(at+size-4)/65536);}
   at+=size;
  }
 }
 if(b.length<16||b.toString('ascii',4,8)!=='ftyp')throw new Error('Only MP4 videos are supported.');boxes(0,b.length);
 if(!duration||!width||!height)throw new Error('Video duration and dimensions could not be verified. Use a standard MP4 export.');
 return {duration,width:Math.round(width),height:Math.round(height)};
}
export async function attachVideo(contentId:string,b:Buffer) {
 return withStorage(b.length,async()=>{
 if(!b.length||b.length>1024*1024*1024)throw new Error('Video must be between 1 byte and 1 GB.');
 const dimensions=inspectMP4(b);const id=randomUUID(),file=mediaDir('social',`${id}.mp4`);
 await mkdir(mediaDir('social'),{recursive:true});await writeFile(file,b,{flag:'wx'});
 const m:Media={url:`/api/social/assets/${id}`,type:'video',mimeType:'video/mp4',bytes:b.length,...dimensions};
 try {await db.run('INSERT INTO social_media(id,content_id,path,metadata_json,created_at) VALUES(?,?,?,?,?)',[id,contentId,file,JSON.stringify(m),new Date().toISOString()]);return {id,...m};}catch(e){await unlink(file).catch(()=>{});throw e;}
 });
}
export async function attachImage(contentId:string,b:Buffer,role?:'thumbnail',variant?:{provider:'instagram';sourceAssetId:string}) {
 return withStorage(8*MiB,async()=>{
 if(!b.length||b.length>8*1024*1024)throw new Error('Images must be at most 8 MB.');
 const image=sharp(b,{limitInputPixels:40_000_000}),metadata=await image.metadata();
 if(!['jpeg','png','webp'].includes(metadata.format||'')||(metadata.pages||1)>1)throw new Error('Use a still JPEG, PNG or WebP image.');
 const data=await preparePublishingImage(b),info=await sharp(data).metadata();
 if(data.length>8*1024*1024)throw new Error('The normalized image exceeds 8 MB.');
 const id=randomUUID(),file=mediaDir('social',`${id}.jpg`);
 await mkdir(mediaDir('social'),{recursive:true});await writeFile(file,data,{flag:'wx'});
 const m:Media={url:`/api/social/assets/${id}`,type:'image',mimeType:'image/jpeg',bytes:data.length,width:info.width!,height:info.height!,...(role?{role}:{}),...(variant?{role:'publishing_variant' as const,variantFor:variant.provider,sourceAssetId:variant.sourceAssetId}:{})};
 try {
  await db.tx(async tx=>{
   const now=new Date().toISOString();
   const locked=await tx.run("UPDATE content_items SET updated_at=? WHERE id=? AND status NOT IN ('approved','scheduled','published','archived','cancelled')",[now,contentId]);
   if(!locked.changes)throw new Error('Return content for review before attaching photos.');
   await tx.run('INSERT INTO social_media(id,content_id,path,metadata_json,created_at) VALUES(?,?,?,?,?)',[id,contentId,file,JSON.stringify(m),now]);
  });
 } catch(e){await unlink(file).catch(()=>{});throw e;}
 return {id,...m};
 });
}
export async function contentMedia(contentId:string,includeVariants=false) {return (await db.all<{id:string;metadata_json:string}>("SELECT id,metadata_json FROM social_media WHERE content_id=? AND storage_state='active' ORDER BY created_at,id",[contentId])).map(r=>({id:r.id,...JSON.parse(r.metadata_json) as Media})).filter(m=>includeVariants||m.role!=='publishing_variant');}
export async function expiredContentMedia(contentId:string) {return (await db.all<{id:string;metadata_json:string;storage_state:string}>("SELECT id,metadata_json,storage_state FROM social_media WHERE content_id=? AND storage_state!='active'",[contentId])).map(r=>({id:r.id,type:(JSON.parse(r.metadata_json) as Media).type,state:r.storage_state}));}
export async function resolveMedia(item:StoredContent,urls:string[]):Promise<PreparedMedia[]> {
 const result:PreparedMedia[]=[];
 for(const url of urls) {
  const asset=/^\/api\/social\/assets\/([0-9a-f-]{36})$/.exec(url);
  if(asset) {
   const row=await db.get<{path:string;metadata_json:string}>("SELECT path,metadata_json FROM social_media WHERE id=? AND content_id=? AND storage_state='active'",[asset[1],item.id]);
   if(!row)throw new Error('Media must be attached to this content before approval.');
   result.push({...JSON.parse(row.metadata_json),file:row.path,id:asset[1]});continue;
  }
  const approved=creativeImageUrls(item.creative);
  const match=/^\/api\/creatives\/([\w-]+)\/([\w.-]+)$/.exec(url);
  const other=/^\/api\/(studio|uploads)\/([0-9a-f-]{36}\.png)$/.exec(url);
  if(!approved.includes(url)||(!match&&!other)||match?.[2].includes('..'))throw new Error('Choose approved media attached to this content.');
  const original=await readFile(match?mediaDir('creatives',match[1],match[2]):mediaDir(other![1],other![2]));
  const {data,info}=await sharp(original).rotate().jpeg({quality:94}).toBuffer({resolveWithObject:true});
  result.push(await storePrepared(item.id,data,info,createHash('sha256').update(data).digest('hex')));
 }
 return result;
}
/** Keep one prepared JPEG per content and source hash; approval and its timestamp stay untouched. */
async function storePrepared(contentId:string,data:Buffer,info:{width:number;height:number},hash:string,extra:Partial<Media>={}):Promise<PreparedMedia> {
  const lookup=()=>db.get<{id:string;path:string;metadata_json:string}>("SELECT id,path,metadata_json FROM social_media WHERE content_id=? AND source_hash=? AND storage_state='active' LIMIT 1",[contentId,hash]);
  let existing=await lookup();
  if(existing){try{await access(existing.path);return {...JSON.parse(existing.metadata_json),id:existing.id,file:existing.path};}catch{/* Rebuild a missing cached copy from the approved original. */}}
  return withStorage(data.length,async()=>{
   let written='';
   try{return await db.tx(async tx=>{
    await tx.run('UPDATE content_items SET updated_at=updated_at WHERE id=?',[contentId]);
    existing=await tx.get("SELECT id,path,metadata_json FROM social_media WHERE content_id=? AND source_hash=? AND storage_state='active' LIMIT 1",[contentId,hash]);
    if(existing){try{await access(existing.path);return {...JSON.parse(existing.metadata_json),id:existing.id,file:existing.path};}catch{/* Rebuild below. */}}
    const id=randomUUID(),file=mediaDir('social',`${id}.jpg`);await mkdir(mediaDir('social'),{recursive:true});await writeFile(file,data,{flag:'wx'});written=file;
    const m:Media={url:`/api/social/assets/${id}`,type:'image',mimeType:'image/jpeg',bytes:data.length,width:info.width,height:info.height,...extra};
    await tx.run('INSERT INTO social_media(id,content_id,path,metadata_json,created_at,source_hash) VALUES(?,?,?,?,?,?)',[id,contentId,file,JSON.stringify(m),new Date().toISOString(),hash]);return {...m,file,id};
   });}catch(e){if(written)await unlink(written).catch(()=>{});throw e;}
  });
}
/** An Instagram copy within the API's documented 4:5–1.91:1 range, used only after Instagram itself refuses the original's shape. */
export async function instagramCopy(contentId:string,m:PreparedMedia):Promise<PreparedMedia> {
 const data=await preparePublishingImage(await readFile(m.file),'instagram'),info=await sharp(data).metadata();
 return storePrepared(contentId,data,{width:info.width!,height:info.height!},`instagram:${m.id}`,{role:'publishing_variant',variantFor:'instagram',sourceAssetId:m.id});
}
const signature=(id:string,exp:string)=>createHmac('sha256',Buffer.from(process.env.TOKEN_ENCRYPTION_KEY||'','base64')).update(`social-media:${id}:${exp}`).digest('base64url');
export function publicMediaUrl(id: string, ttlMs = 24 * 3600_000) {
 const exp = String(Date.now() + ttlMs);
 return `${process.env.APP_URL?.replace(/\/+$/, '')}/api/social/media/${id}?expires=${exp}&signature=${signature(id, exp)}`;
}
export function validMediaSignature(id:string,exp:string,sig:string) {return /^\d+$/.test(exp)&&Number(exp)>Date.now()&&Number(exp)<=Date.now()+24*3600_000&&signature(id,exp)===sig;}
export function validateMedia(provider:SocialProvider,input:PublishInput,media:Media[],caption:string) {
 if(input.kind==='document'&&provider!=='linkedin')throw new Error('PDF carousel publishing is available on LinkedIn.');
 if(input.kind==='story'&&(!supportsStory(provider)||input.mode!=='direct'))throw new Error('Story publishing is unavailable for this platform or mode.');
 const ordered=input.kind==='carousel'||input.kind==='document';
 if(ordered&&provider!=='instagram'&&media.some(m=>m.type!=='image'))throw new Error('Carousels contain images only.');
 if(ordered&&provider!=='linkedin'&&new Set(media.map(m=>m.url)).size!==media.length)throw new Error('Select each carousel image only once.');
 if(provider==='linkedin'){if(input.mode!=='direct'||caption.length>3000)throw new Error('LinkedIn requires direct publishing and a caption up to 3,000 characters.');if(new Set(media.map(m=>m.url)).size!==media.length)throw new Error('Select each LinkedIn media item only once.');}
 if(input.kind==='text') {if(!['facebook','linkedin'].includes(provider)||media.length||!caption.trim())throw new Error('Text publishing requires a Facebook or LinkedIn caption and no media.');return;}
 if(!media.length||!ordered&&media.length!==1)throw new Error('Select one media item, or use a carousel.');
 // A post or Reel never goes out silent: only Stories (and Snapchat Stories) carry no caption.
 if(input.kind!=='story'&&!(provider==='snapchat'&&input.snapTarget!=='spotlight')&&!caption.trim())throw new Error('النص (الكابشن) فاضي للمنصة دي. اكتبه قبل النشر علشان المنشور ما ينزلش من غير كلام.');
 if(input.kind==='image'&&media.some(m=>m.type!=='image')||input.kind==='video'&&media.some(m=>m.type!=='video'))throw new Error('Media does not match the selected content type.');
 if(provider==='instagram'&&input.kind!=='story'&&caption.length>2200)throw new Error('Instagram captions are limited to 2,200 characters.');
 if(ordered) {
  const limits=CAROUSEL_LIMITS[provider];
  if(!limits||media.length<limits[0]||media.length>limits[1])throw new Error('Invalid carousel length.');
 }
 if(provider==='tiktok'&&new Set(media.map(m=>m.url)).size!==media.length)throw new Error('Select each TikTok media item only once.');
 for(const m of media) {
  if(!m.bytes||!m.width||!m.height)throw new Error('Media size and dimensions must be verified.');
  if(m.type==='image'&&(m.bytes>8*1024*1024||m.mimeType!=='image/jpeg'))throw new Error('Images must be JPEG and at most 8 MB.');
  if(input.kind==='story'&&provider!=='instagram'&&(m.width*16!==m.height*9 || m.width<540 || m.height<960))throw new Error('Use 9:16 Story media, ideally 1080×1920.');
  if(input.kind==='story'&&m.type==='video'&&((m.duration||0)<3||(m.duration||0)>60))throw new Error('Story videos must be 3–60 seconds.');
  if(provider==='instagram'&&input.kind!=='story'&&m.type==='image'&&!fitsInstagram(m))throw new Error('مقاس الصورة مش مناسب لمنشور إنستجرام: لازم يكون من 3:4 طولي لحد 1.91:1 عرضي. الصور 9:16 تنزل ستوري.');
  if(m.type==='video'&&(!m.duration||m.duration<=0||!['video/mp4','video/quicktime'].includes(m.mimeType)))throw new Error('Use a verified MP4 or MOV video.');
  if(provider==='tiktok'&&((m.duration||0)>600||Math.min(m.width,m.height)<360))throw new Error('TikTok media exceeds the supported limits.');
  if(provider==='instagram'&&m.type==='video'&&((m.duration||0)>900||(m.duration||0)<3))throw new Error('Instagram video duration must be 3–900 seconds.');
  if(provider==='linkedin'&&m.type==='video'&&((m.duration||0)>1800||m.bytes>1024*1024*1024))throw new Error('LinkedIn videos must be at most 30 minutes and 1 GB in this app.');
  if(provider==='snapchat'&&(m.width<540||m.height<960||m.type==='video'&&((m.duration||0)<5||(m.duration||0)>60)))throw new Error('Snapchat requires at least 540×960; video duration 5–60 seconds.');
 }
 if(provider==='youtube'&&(!input.privacy||!['private','unlisted','public'].includes(input.privacy)||!input.categoryId||typeof input.madeForKids!=='boolean'))throw new Error('Choose YouTube privacy, category and audience.');
}
