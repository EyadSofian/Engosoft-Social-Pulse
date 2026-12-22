import { createCipheriv, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, readFile, stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { accessToken } from './credentials.js';
import { graphRead, graphBase } from './accounts.js';
import { headers, postJSON, request, ProviderError } from './http.js';
import { loadSecret, saveSecret } from './store.js';
import { instagramCopy, publicMediaUrl, type PreparedMedia } from './media.js';
import type { PublishInput, PublishJob, PublishResult, SocialAccount } from './types.js';
export class PublicationValidationError extends Error {}
export type Persist=(result:PublishResult)=>Promise<void>;
const tik='https://open.tiktokapis.com/v2/post/publish/';
const graphPost=(path:string,token:string,value:unknown)=>postJSON(`${graphBase()}/${path}`,token,value);
/**
 * The selected Facebook Page's own token. With env:meta the stored token is a user token: it may write through the
 * Page token but cannot always read the Page's posts back (Facebook answers code 100), so writes *and* reads of Page
 * posts go through the Page token. `write` also requires the right to create content on that Page.
 */
async function facebookPageToken(account:SocialAccount,token:string,write=false):Promise<string> {
 if(account.credentialSource!=='env:meta')return token;
 const pages=await graphRead('me/accounts',token,{fields:'id,access_token,tasks',limit:'100'});
 const page=pages.data?.find((p:any)=>p.id===account.externalId);
 if(!page?.access_token||write&&!page.tasks?.some((t:string)=>['CREATE_CONTENT','MANAGE'].includes(t)))throw new ProviderError(403,'page_create_content_required');
 return page.access_token;
}
const remoteId=(id:unknown)=>{if(typeof id!=='string'||!id)throw new ProviderError(502,'missing_remote_id');return id;};
export async function creatorInfo(account:SocialAccount) {return (await postJSON(tik+'creator_info/query/',await accessToken(account),{})).data;}
/** Bytes [start, end) of a file, read on their own: a 200 MB video is never held in memory whole (Railway bills RAM). */
async function readRange(file:string,start:number,end:number):Promise<Buffer> {
 const handle=await open(file,'r');
 try{const buffer=Buffer.alloc(end-start);const {bytesRead}=await handle.read(buffer,0,end-start,start);return buffer.subarray(0,bytesRead);}finally{await handle.close();}
}
/** Sends bytes to a platform upload URL: a buffer, or a byte range of a file streamed from disk. */
async function transfer(url:string,token:string,data:Buffer|{file:string;start:number;end:number},extra:Record<string,string>={},method='PUT') {
 const u=new URL(url);
 if(u.protocol!=='https:'||u.username||u.password||!(u.hostname==='www.googleapis.com'||/^(?:open-upload|upload(?:\.[a-z0-9-]+)?)\.tiktokapis\.com$/.test(u.hostname)))throw new Error('Unexpected upload destination.');
 const body=Buffer.isBuffer(data)?data as unknown as BodyInit:Readable.toWeb(createReadStream(data.file,{start:data.start,end:data.end-1})) as unknown as BodyInit;
 let r:Response;try{r=await fetch(url,{method,headers:{...extra,...(token?headers(token):{})},body,redirect:'error',signal:AbortSignal.timeout(Buffer.isBuffer(data)?120_000:600_000),...(Buffer.isBuffer(data)?{}:{duplex:'half'})} as RequestInit);}catch{throw new ProviderError(0,'transfer_unknown');}
 if(!r.ok)throw new ProviderError(r.status,'transfer_failed',r.status>=500);
 return r;
}
/**
 * Create an Instagram image container from the original file, as Meta's own tools do. A container is not a post, so when
 * Instagram refuses the shape (36003 / 2207009) it is safe to ask once more with a copy inside its documented range.
 */
async function instagramImage(path:string,token:string,contentId:string,m:PreparedMedia,fields:Record<string,unknown>) {
 try{return await graphPost(path,token,{...fields,image_url:publicMediaUrl(m.id)});}
 catch(e){
  if(!(e instanceof ProviderError)||e.code!=='36003'&&!e.detail.includes('subcode 2207009'))throw e;
  return graphPost(path,token,{...fields,image_url:publicMediaUrl((await instagramCopy(contentId,m)).id)});
 }
}
function facebookStoryResult(response: Record<string, any>): PublishResult {
 if(response.success!==true||!(typeof response.post_id==='string'&&response.post_id||Number.isSafeInteger(response.post_id)))return {state:'unknown',phase:'facebook_story',error:'Facebook did not confirm the Story ID.'};
 const externalId=remoteId(String(response.post_id));
 return {state:'published',remoteId:externalId,externalId,phase:'facebook_story'};
}
export async function submit(account:SocialAccount,input:PublishInput,caption:string,title:string,media:PreparedMedia[],job:PublishJob,persist:Persist,cover?:PreparedMedia):Promise<PublishResult> {
 const token=await accessToken(account),id=encodeURIComponent(account.externalId);
 if (cover && input.kind === 'video' && ['facebook', 'youtube'].includes(account.provider)) await saveSecret(`video-cover:${job.id}`, { file: cover.file, mimeType: cover.mimeType, applied: false });
 if(account.provider==='facebook') {
  // Resolve the selected Page token, rather than posting with a user token.
  const pageToken=await facebookPageToken(account,token,true);
  if(input.kind==='carousel'||input.kind==='story') {
   const m=media[0];
   if(input.kind==='story')await persist({state:'processing',phase:'facebook_story'});
   if(input.kind==='story'&&m.type==='video') {
    const started=await graphPost(`${id}/video_stories`,pageToken,{upload_phase:'start'});
    const videoId=remoteId(started.video_id);
    const upload=new URL(started.upload_url);
    if(upload.origin!=='https://rupload.facebook.com'||upload.username||upload.password)throw new PublicationValidationError('Unexpected Facebook Story upload destination.');
    const uploaded=await request(upload.href,{method:'POST',headers:{Authorization:`OAuth ${pageToken}`,file_url:publicMediaUrl(m.id)},redirect:'error'});
    if(uploaded.success!==true)throw new PublicationValidationError('Facebook did not accept the Story video.');
    const story=await graphPost(`${id}/video_stories`,pageToken,{upload_phase:'finish',video_id:videoId});
    return facebookStoryResult(story);
   }
   const attached: {media_fbid:string}[]=[];
   for(const slide of media) {
    const photo=await graphPost(`${id}/photos`,pageToken,{url:publicMediaUrl(slide.id),published:false});
    attached.push({media_fbid:remoteId(photo.id)});
   }
   if(input.kind==='story') return facebookStoryResult(await graphPost(`${id}/photo_stories`,pageToken,{photo_id:attached[0].media_fbid}));
   const post=await graphPost(`${id}/feed`,pageToken,{message:caption,attached_media:attached});
   const externalId=remoteId(post.id);
   const evidence={state:'processing',remoteId:externalId,externalId,phase:'facebook_post'} as const;
   await persist(evidence);
   return poll(account,{...job,...evidence});
  }
  const r=input.kind==='text'?await graphPost(`${id}/feed`,pageToken,{message:caption}):input.kind==='image'?await graphPost(`${id}/photos`,pageToken,{url:publicMediaUrl(media[0].id),caption}):await postJSON(`https://graph-video.facebook.com/${process.env.META_API_VERSION||'v24.0'}/${id}/videos`,pageToken,{file_url:publicMediaUrl(media[0].id),description:caption,title});
  const externalId=remoteId(r.post_id||r.id);await persist({state:'processing',remoteId:externalId,externalId,phase:input.kind==='video'?'facebook_video':'facebook_post'});
  return poll(account,{...job,state:'processing',remoteId:externalId,externalId,phase:input.kind==='video'?'facebook_video':'facebook_post'});
 }
 if(account.provider==='instagram') {
  const quota=await graphRead(`${id}/content_publishing_limit`,token,{fields:'quota_usage,config'});
  if(quota.data?.some((x:any)=>x.config?.quota_total&&x.quota_usage>=x.config.quota_total))throw new ProviderError(429,'publishing_limit');
  if(input.kind==='story') {
   const m=media[0];
   const r=await graphPost(`${id}/media`,token,{media_type:'STORIES',[m.type==='video'?'video_url':'image_url']:publicMediaUrl(m.id)});
   const result={state:'processing',remoteId:remoteId(r.id),phase:'instagram_story_container'} as const;
   await persist(result);
   return result;
  }
  const children:string[]=[];
  if(input.kind==='carousel') for(const m of media) {
   const c=m.type==='video'?await graphPost(`${id}/media`,token,{video_url:publicMediaUrl(m.id),media_type:'VIDEO',is_carousel_item:true}):await instagramImage(`${id}/media`,token,input.contentId,m,{is_carousel_item:true});children.push(remoteId(c.id));
  }
  const m=media[0];const r=!children.length&&m.type==='image'?await instagramImage(`${id}/media`,token,input.contentId,m,{caption}):await graphPost(`${id}/media`,token,{caption,...(children.length?{media_type:'CAROUSEL',children:children.join(',')}:{media_type:'REELS',video_url:publicMediaUrl(m.id),...(cover?{cover_url:publicMediaUrl(cover.id)}:input.videoCoverTimestampMs!==undefined?{thumb_offset:input.videoCoverTimestampMs}:{})})});
  const container=remoteId(r.id);await persist({state:'processing',remoteId:container,phase:'instagram_container'});return {state:'processing',remoteId:container,phase:'instagram_container'};
 }
 if(account.provider==='tiktok') {
  let info:Record<string,any>={};
  if(input.mode==='direct') {
   info=await creatorInfo(account);
   if(!info.privacy_level_options?.includes(input.privacy))throw new PublicationValidationError('Choose one of the latest privacy options for this creator.');
   if(process.env.TIKTOK_DIRECT_POST_APPROVED!=='true'&&input.privacy!=='SELF_ONLY')throw new PublicationValidationError('Unaudited TikTok apps are restricted to SELF_ONLY.');
   if(media.some(m=>m.type==='video'&&(m.duration||0)>info.max_video_post_duration_sec))throw new PublicationValidationError('Video exceeds the creator’s maximum duration.');
  }
  if(input.brandContent&&input.privacy==='SELF_ONLY')throw new PublicationValidationError('Paid partnerships cannot use SELF_ONLY privacy.');
  const post_info={...(input.videoCoverTimestampMs!==undefined?{video_cover_timestamp_ms:input.videoCoverTimestampMs}:{}),title:caption,privacy_level:input.privacy,disable_comment:info.comment_disabled||input.disableComment!==false,disable_duet:info.duet_disabled||input.disableDuet!==false,disable_stitch:info.stitch_disabled||input.disableStitch!==false,brand_content_toggle:input.brandContent===true,brand_organic_toggle:input.brandOrganic===true,is_aigc:input.isAiGenerated===true};
  let r:Record<string,any>;
  if(media[0].type==='image') {
   const origin=new URL(process.env.APP_URL!);const verified=(process.env.TIKTOK_VERIFIED_MEDIA_ORIGINS||'').split(',').map(x=>x.trim());
   if(!verified.includes(origin.origin))throw new PublicationValidationError('Verify APP_URL as a TikTok media domain, then configure TIKTOK_VERIFIED_MEDIA_ORIGINS.');
   r=await postJSON(tik+'content/init/',token,{post_info:{...post_info,title:title.slice(0,90),description:caption},source_info:{source:'PULL_FROM_URL',photo_cover_index:0,photo_images:media.map(m=>publicMediaUrl(m.id))},post_mode:input.mode==='draft'?'MEDIA_UPLOAD':'DIRECT_POST',media_type:'PHOTO'});
  } else {
   const size=(await stat(media[0].file)).size,chunkSize=Math.min(size,16*1024*1024),chunks=Math.max(1,Math.floor(size/chunkSize));
   r=await postJSON(tik+(input.mode==='draft'?'inbox/video/init/':'video/init/'),token,{...(input.mode==='direct'?{post_info}:{}),source_info:{source:'FILE_UPLOAD',video_size:size,chunk_size:chunkSize,total_chunk_count:chunks}});
   const publishId=remoteId(r.data?.publish_id);await persist({state:'processing',remoteId:publishId,phase:'tiktok_transfer'});
   // One 16 MB chunk in memory at a time.
   for(let i=0;i<chunks;i++) {const start=i*chunkSize,end=i===chunks-1?size:Math.min(size,start+chunkSize);await transfer(r.data.upload_url,'',await readRange(media[0].file,start,end),{'Content-Type':media[0].mimeType,'Content-Length':String(end-start),'Content-Range':`bytes ${start}-${end-1}/${size}`});}
  }
  return {state:input.mode==='draft'?'awaiting_user':'processing',remoteId:remoteId(r.data?.publish_id),phase:'tiktok_status'};
 }
 if(account.provider==='snapchat') {
  const m=media[0],target=input.kind==='story'?'story':input.snapTarget||'story';
  if(target==='spotlight'&&(m.type!=='video'||(m.duration||0)<6||caption.length>160||!input.locale))throw new PublicationValidationError('Spotlight needs a 6–60 second video, locale, and at most 160 description characters.');
  const key=randomBytes(32),iv=randomBytes(16),cipher=createCipheriv('aes-256-cbc',key,iv),bytes=await readFile(m.file);
  const encrypted=Buffer.concat([cipher.update(bytes),cipher.final()]);
  const base=`https://businessapi.snapchat.com/v1/public_profiles/${id}`;
  const created=await postJSON(`${base}/media`,token,{type:m.type==='image'?'IMAGE':'VIDEO',name:title,key:key.toString('base64'),iv:iv.toString('base64')});
  const mediaId=remoteId(created.media_id);await persist({state:'processing',remoteId:mediaId,phase:'snapchat_transfer'});
  for(const path of [created.add_path,created.finalize_path])if(typeof path!=='string'||!path.startsWith('/')||path.startsWith('//'))throw new Error('Invalid Snapchat media transfer path.');
  for(let start=0,part=1;start<encrypted.length;start+=32*1024*1024,part++) {
   const form=new FormData();form.set('action','ADD');form.set('part_number',String(part));form.set('file',new Blob([new Uint8Array(encrypted.subarray(start,start+32*1024*1024))]),'media.enc');
   await request(`https://businessapi.snapchat.com${created.add_path}`,{method:'POST',headers:headers(token),body:form});
  }
  const finalize=new FormData();finalize.set('action','FINALIZE');await request(`https://businessapi.snapchat.com${created.finalize_path}`,{method:'POST',headers:headers(token),body:finalize});
  await persist({state:'processing',phase:`snapchat_${target}_submitting`});
  const r=await postJSON(`${base}/${target==='story'?'stories':'spotlights'}`,token,{media_id:mediaId,...(target==='spotlight'?{description:caption,locale:input.locale}:{})});
  if(target==='spotlight')return {state:'processing',remoteId:remoteId(r.spotlight_id),externalId:r.spotlight_id,phase:'snapchat_spotlight'};
  // Story POST returns SUCCESS without a post ID. Acceptance is not proof of a live Story.
  return {state:'unknown',phase:'snapchat_story',error:'Snapchat accepted the Story request without a post ID. Verify the live Story before recording publication evidence.'};
 }
 if(account.provider==='youtube') {
  if(!title.trim()||title.length>100||/[<>]/.test(title)||caption.length>5000)throw new PublicationValidationError('YouTube title/description is invalid.');
  const m=media[0];const r=await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status&notifySubscribers=false',{method:'POST',headers:{...headers(token),'Content-Type':'application/json','X-Upload-Content-Length':String(m.bytes),'X-Upload-Content-Type':m.mimeType},body:JSON.stringify({snippet:{title,description:caption,categoryId:input.categoryId,tags:input.tags||[]},status:{privacyStatus:input.privacy,selfDeclaredMadeForKids:input.madeForKids}}),redirect:'error',signal:AbortSignal.timeout(30_000)});
  if(!r.ok)throw new ProviderError(r.status,'youtube_upload_init_failed');const location=r.headers.get('location');
  if(!location||new URL(location).origin!=='https://www.googleapis.com')throw new Error('Invalid YouTube upload session.');
  await saveSecret(`upload:${job.id}`,{url:location,bytes:m.bytes,file:m.file,mime:m.mimeType});await persist({state:'processing',phase:'youtube_transfer'});
  const response=await transfer(location,token,{file:m.file,start:0,end:m.bytes},{'Content-Type':m.mimeType,'Content-Length':String(m.bytes)}),body=await response.json();
  return {state:'processing',remoteId:remoteId(body.id),externalId:body.id,phase:'youtube_processing'};
 }
 throw new Error('This publishing operation is unavailable.');
}
export async function poll(account:SocialAccount,job:PublishJob):Promise<PublishResult> {
 const token=await accessToken(account),id=job.remoteId;
 if(account.provider==='tiktok'&&id) {
  const r=await postJSON(tik+'status/fetch/',token,{publish_id:id}),d=r.data;
  const external=String(d?.publicaly_available_post_id?.[0]||d?.publicly_available_post_id?.[0]||'');
  if(d?.status==='FAILED')return {state:'failed',error:'TikTok rejected this publication. Check consent, media and creator settings.'};
  if(d?.status==='PUBLISH_COMPLETE'&&external)return {state:'published',externalId:external};
  return {state:d?.status==='SEND_TO_USER_INBOX'?'awaiting_user':'processing',error:d?.status==='PUBLISH_COMPLETE'&&!external?'TikTok completed processing; a post ID is not available yet.':undefined};
 }
 if(account.provider==='instagram'&&id) {
  if(job.phase?.startsWith('instagram_story_')) {
   if(job.externalId) {
    const stories=await graphRead(`${encodeURIComponent(account.externalId)}/stories`,token,{fields:'id',limit:'100'});
    const story=stories.data?.find((m:any)=>m.id===job.externalId);
    return story?{state:'published',externalId:story.id}:{state:'processing'};
   }
   const c=await graphRead(id,token,{fields:'status_code'});
   if(job.phase==='instagram_story_publishing'||c.status_code==='PUBLISHED')return {state:'unknown',error:'Verify the Story on Instagram before sending it again.'};
   if(['ERROR','EXPIRED'].includes(c.status_code))return {state:'failed',error:'Instagram Story processing failed or expired.'};
   return {state:'processing',phase:c.status_code==='FINISHED'?'instagram_story_ready':'instagram_story_container'};
  }
  if(job.externalId) {const m=await graphRead(job.externalId,token,{fields:'id,permalink,timestamp'});if(m.id===job.externalId&&m.permalink)return {state:'published',externalId:m.id,url:m.permalink};return {state:'processing'};}
  const c=await graphRead(id,token,{fields:'status_code'});
  if(['ERROR','EXPIRED'].includes(c.status_code))return {state:'failed',error:'Instagram media processing failed or expired.'};
  // A lost media_publish response must never cause a second submission.
  if(job.phase==='instagram_publishing'||c.status_code==='PUBLISHED')return {state:'unknown',error:'Verify the published media ID on Instagram before any new submission.'};
  return {state:'processing',phase:c.status_code==='FINISHED'?'instagram_ready':'instagram_container'};
 }
 if(account.provider==='facebook'&&id) {
  const pageToken=await facebookPageToken(account,token);
  if(job.phase==='facebook_video') {
   const v=await graphRead(id,pageToken,{fields:'id,status,permalink_url'});
   if(v.status?.video_status==='ready')return {state:'published',externalId:id,url:v.permalink_url||'',error:await applySavedVideoCover(account, job, id, token)};
   if(v.status?.video_status==='error')return {state:'failed',error:'Facebook video processing failed.'};return {state:'processing'};
  }
  const p=await graphRead(id,pageToken,{fields:'id,is_published,permalink_url'});return p.is_published===true?{state:'published',externalId:p.id,url:p.permalink_url||''}:{state:'processing'};
 }
 if(account.provider==='snapchat'&&id&&job.phase==='snapchat_spotlight') {
  const r=await request(`https://businessapi.snapchat.com/v1/public_profiles/${encodeURIComponent(account.externalId)}/spotlights/${encodeURIComponent(id)}`,{headers:headers(token)},true);
  const spotlight=r.spotlights?.find((x:any)=>x.spotlight?.id===id)?.spotlight;
  if(spotlight?.status==='LIVE')return {state:'published',externalId:id};
  if(['REJECTED','FAILED'].includes(spotlight?.status))return {state:'failed',error:'Snapchat did not approve the Spotlight.'};return {state:'processing'};
 }
 if(account.provider==='youtube') {
  let external=job.externalId||id;
  if(!external) {
   const session=await loadSecret<{url:string;bytes:number;file:string;mime:string}>(`upload:${job.id}`);if(!session)return {state:'unknown',error:'Upload session unavailable. Verify channel uploads before retrying.'};
   const r=await fetch(session.url,{method:'PUT',headers:{...headers(token),'Content-Length':'0','Content-Range':`bytes */${session.bytes}`},redirect:'error',signal:AbortSignal.timeout(30_000)});
   if(r.status===308) {
    const offset=Number(/bytes=0-(\d+)/.exec(r.headers.get('range')||'')?.[1]||'-1')+1;
    if(offset<0||offset>=session.bytes)return {state:'unknown',error:'Invalid resumable upload offset.'};
    const size=(await stat(session.file)).size;const transferred=await transfer(session.url,token,{file:session.file,start:offset,end:size},{'Content-Type':session.mime,'Content-Length':String(size-offset),'Content-Range':`bytes ${offset}-${size-1}/${size}`});const b=await transferred.json();
    return {state:'processing',externalId:remoteId(b.id),remoteId:b.id,phase:'youtube_processing'};
   }
   if(!r.ok)return {state:'unknown',error:'Upload session expired or unavailable. Verify channel uploads before retrying.'};
   const body=await r.json();external=body.id;
  }
  if(!external)return {state:'unknown'};
  const r=await request(`https://www.googleapis.com/youtube/v3/videos?${new URLSearchParams({part:'id,status,processingDetails',id:external})}`,{headers:headers(token)},true),v=r.items?.[0];
  if(v?.status?.uploadStatus==='processed'&&v?.processingDetails?.processingStatus==='succeeded')return {state:'published',externalId:external,url:`https://www.youtube.com/watch?v=${external}`,error:await applySavedVideoCover(account, job, external, token)};
  if(['failed','rejected','deleted'].includes(v?.status?.uploadStatus))return {state:'failed',error:'YouTube rejected or failed to process the upload.'};return {state:'processing',externalId:external,remoteId:external};
 }
 return {state:'unknown',error:'The outcome needs manual verification before any retry.'};
}
export async function publishInstagramContainer(account:SocialAccount,job:PublishJob) {
 const r=await graphPost(`${account.externalId}/media_publish`,await accessToken(account),{creation_id:job.remoteId});return remoteId(r.id);
}

/** The publisher explicitly chooses evidence; verify that exact external ID on the selected account. */
export async function verifyEvidence(account:SocialAccount,externalId:string,job:PublishJob):Promise<PublishResult> {
 const token=await accessToken(account),id=encodeURIComponent(externalId);
 if(account.provider==='instagram') {
  const story=job.kind==='story'||job.phase?.startsWith('instagram_story_');
  const r=await graphRead(`${encodeURIComponent(account.externalId)}/${story?'stories':'media'}`,token,{fields:story?'id':'id,permalink',limit:'100'}),m=r.data?.find((x:any)=>x.id===externalId);
  if(story&&m)return {state:'published',externalId};
  if(m?.permalink)return {state:'published',externalId,url:m.permalink};
 } else if(account.provider==='facebook') {
  const pageToken=await facebookPageToken(account,token);
  if(job.kind==='story'||job.phase==='facebook_story') {
   const stories=await graphRead(`${encodeURIComponent(account.externalId)}/stories`,pageToken,{limit:'100'});
   const story=stories.data?.find((s:any)=>String(s.post_id)===externalId&&['PUBLISHED','ARCHIVED'].includes(s.status));
   if(story)return {state:'published',externalId,url:story.url};
   throw new PublicationValidationError('This exact Story could not be verified on the selected Facebook Page.');
  }
  const p=await graphRead(id,pageToken,{fields:'id,from,is_published,permalink_url'});
  if(p.id===externalId&&p.from?.id===account.externalId&&p.is_published===true)return {state:'published',externalId,url:p.permalink_url||''};
 } else if(account.provider==='youtube') {
  const r=await request(`https://www.googleapis.com/youtube/v3/videos?${new URLSearchParams({part:'snippet,status,processingDetails',id:externalId})}`,{headers:headers(token)},true),v=r.items?.find((x:any)=>x.id===externalId&&x.snippet?.channelId===account.externalId);
  if(v?.status?.uploadStatus==='processed'&&v.processingDetails?.processingStatus==='succeeded')return {state:'published',externalId,url:`https://www.youtube.com/watch?v=${externalId}`};
 } else if(account.provider==='tiktok') {
  const r=await postJSON('https://open.tiktokapis.com/v2/video/query/?fields=id,share_url',token,{filters:{video_ids:[externalId]}}),v=r.data?.videos?.find((x:any)=>x.id===externalId);
  if(v)return {state:'published',externalId,url:v.share_url||''};
 } else if(job.phase==='snapchat_story') {
  const r=await request(`https://businessapi.snapchat.com/v1/public_profiles/${encodeURIComponent(account.externalId)}/stories?limit=100`,{headers:headers(token)},true);
  if(r.stories?.some((x:any)=>x.story?.id===externalId))return {state:'published',externalId};
 } else if(account.provider==='snapchat') {
  const r=await poll(account,{...job,remoteId:externalId,phase:'snapchat_spotlight'});if(r.state==='published')return r;
 }
 throw new PublicationValidationError('This exact published ID could not be verified on the selected account.');
}

/** A thumbnail is a second write after the video exists and has finished processing. Never upload the video again if this fails. */
async function applySavedVideoCover(account: SocialAccount, job: PublishJob, externalId: string, token: string): Promise<string | undefined> {
 const key = `video-cover:${job.id}`;
 const cover = await loadSecret<{file:string;mimeType:string;applied:boolean;warning?:string}>(key);
 if (!cover || cover.applied) return cover?.warning;
 try {
  const bytes = await readFile(cover.file);
  if (account.provider === 'youtube') {
   await request(`https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${encodeURIComponent(externalId)}&uploadType=media`, {method:'POST', headers:{...headers(token),'Content-Type':cover.mimeType}, body:bytes as unknown as BodyInit});
  } else {
   // env:meta uses a user token for reads, but Page writes require the selected Page token.
   let pageToken = token;
   if (account.credentialSource === 'env:meta') {
    const pages = await graphRead('me/accounts', token, {fields:'id,access_token',limit:'100'});
    pageToken = pages.data?.find((p:any) => p.id === account.externalId)?.access_token;
    if (!pageToken) throw new Error('page_token_required');
   }
   const form = new FormData(); form.set('is_preferred','true'); form.set('source',new Blob([new Uint8Array(bytes)],{type:cover.mimeType}),'cover.jpg');
   await request(`${graphBase()}/${encodeURIComponent(externalId)}/thumbnails`, {method:'POST',headers:headers(pageToken),body:form});
  }
  await saveSecret(key, {...cover,applied:true});
 } catch {
  const warning = 'الفيديو اتنشر، لكن المنصة لم تؤكد إضافة الغلاف المخصص. راجع الغلاف من المنصة؛ لا تعيد نشر الفيديو.';
  await saveSecret(key, {...cover,applied:true,warning}); return warning;
 }
}
