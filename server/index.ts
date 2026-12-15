import 'dotenv/config';
import express from 'express';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { checkAlerts } from './alerts.js';
import { parseCalendar } from './calendar.js';
import { applyPlanPatch, newPlan, isPlanPlatform, missingPublishProof, planState, engagementRate } from './domain.js';
import { deletePlan, dismissAlert, getAlerts, getAudience, getConnectorStatuses, getObserved, getPlan, getPlans, getWebsiteDaily, getWebsitePages, saveImportedPlan, savePlan } from './store.js';
import { runSync } from './sync.js';
import { pollPendingJobs } from './social/publishing.js';
import { registerMetaCommentWebhook } from './social/comment-routes.js';
import { pollSocialComments, runCommentQueue } from './social/comments.js';
import { registerSocialRoutes } from './social/routes.js';
import { runDuePublications } from './social/queue.js';
import { randomUUID } from 'node:crypto';
import type { PlanPlatform } from './types.js';
import { readOdooSchedule } from './odoo.js';
import { generatePostImage, imageRequest } from './post-image.js';
import { briefRequest, generateCreativeBrief } from './creative-brief.js';
import { applyCreativeCommand, creativeEditRequest } from './creative-edit.js';
import { adaptFullCreative, generateFullCreative, isCanvasTarget, loadFullCreativeRun, recoverInterruptedRuns } from './creative-intelligence/generation/full-creative.js';
import { resolveFollowDesign, templateCampaign } from './creative-intelligence/generation/follow-design.js';
import { canEdit, getContent } from './workspace.js';
import { THEME_IDS } from '../src/domain/design-engine.js';
import { getJob, startJob, toPublicRun } from './creative-intelligence/generation/jobs.js';
import { editRunResult, undoRunEdit } from './creative-intelligence/generation/result-edit.js';
import { bootstrapAdmin, requirePermission, requireUser, userCan } from './auth.js';
import { registerAuthRoutes, registerWorkspaceRoutes } from './workspace-routes.js';
import { countTemplateUse, getTemplate, registerAiTemplateRoutes } from './ai-templates.js';
import { registerStudioRoutes } from './studio-routes.js';
import { registerBrandTemplateRoutes } from './brand-templates.js';
import { registerCaptionRoutes } from './captions.js';
import { registerContentKitRoutes } from './content-intelligence/kit.js';
import { db, initDb } from './db.js';
import { mediaDir } from './paths.js';
import { registerUsageRoutes, requireAiBudget } from './usage.js';
import { registerNotifyRoutes } from './notify.js';
import { registerPushRoutes } from './push/index.js';
import { insightsTick, registerInsightRoutes } from './insights/index.js';
import { registerSvgTemplateRoutes } from './svg-templates.js';
import { campaignIdentity, registerCampaignRoutes } from './campaigns.js';
import { registerScheduleRoutes } from './course-schedule.js';
import { registerCourseProfileRoutes, seedCourseCatalog, syncFromWebsite } from './course-profiles.js';
import { registerPostThumbnailRoutes } from './post-thumbnails.js';
import { seedBuiltinTemplates } from './builtin-templates.js';
import { recoverReferenceJobs, registerReferenceDesignRoutes } from './reference-designs.js';
import { registerStorageRoutes } from './storage-routes.js';
import { storageWriteGuard } from './storage.js';
import { runStorageMaintenance } from './storage-retention.js';
import { registerGoogleCalendarRoutes } from './google/routes.js';
import { registerGa4Routes } from './google/analytics-routes.js';
import { registerCalendarPostRoutes } from './calendar-posts.js';
import { syncGoogleCalendars } from './google/calendar-sync.js';
import { registerRadarRoutes } from './competitor-radar/routes.js';
import { radarTick } from './competitor-radar/run.js';
import { registerNodMcpRoute } from './nod-mcp.js';

const app=express();const port=Number(process.env.PORT)||4100;const host=process.env.HOST||'127.0.0.1';
app.disable('x-powered-by');app.set('trust proxy',1);
registerMetaCommentWebhook(app);
app.use('/api/ai',express.json({limit:'18mb'}));app.use('/api/studio',express.json({limit:'18mb'}));app.use('/api/svg-templates',express.json({limit:'16mb'}));app.use('/api/uploads',express.json({limit:'16mb'}));app.use('/api/brand-templates/render',express.json({limit:'24mb'}));app.use(express.json({limit:'1mb'}));
app.get('/api/health',(_req,res)=>res.json({ok:true}));
// Outside agents (Nod) use a bearer token, not a session cookie, so this sits before the sign-in guard.
registerNodMcpRoute(app);
registerAuthRoutes(app);
// Provider callbacks validate state and the initiating user; signed media is narrowly scoped to one expiring asset.
const PUBLIC_API=new Set(['/api/health','/api/auth/login','/api/auth/logout',...['facebook','instagram','tiktok','snapchat','youtube','drive'].map(p=>`/api/oauth/${p}/callback`)]);
app.use('/api',(req,res,next)=>(PUBLIC_API.has(req.originalUrl.split('?')[0])||/^\/api\/social\/media\/[0-9a-f-]{36}$/.test(req.originalUrl.split('?')[0]))?next():requireUser(req,res,next));
app.use('/api',storageWriteGuard);
registerWorkspaceRoutes(app);
registerStorageRoutes(app);
registerSocialRoutes(app);
registerGoogleCalendarRoutes(app);
registerGa4Routes(app);
registerCalendarPostRoutes(app);
registerAiTemplateRoutes(app);
registerCampaignRoutes(app);
registerScheduleRoutes(app);
registerStudioRoutes(app);
registerCaptionRoutes(app);
registerContentKitRoutes(app);
registerUsageRoutes(app);
registerNotifyRoutes(app);
registerPushRoutes(app);
registerInsightRoutes(app);
registerSvgTemplateRoutes(app);
registerReferenceDesignRoutes(app);
registerBrandTemplateRoutes(app);
registerCourseProfileRoutes(app);
registerPostThumbnailRoutes(app);
registerRadarRoutes(app);
app.get('/api/odoo/schedule',async(_req,res)=>{
 const result=await readOdooSchedule();
 res.setHeader('Cache-Control','no-store');
 res.status(result.status==='error'?502:200).json(result);
});
const imageCalls=new Map<string,number[]>();
const briefCalls=new Map<string,number[]>();
app.post('/api/ai/creative-brief',requirePermission('design.free'),requireAiBudget,async(req,res)=>{
 const parsed=briefRequest.safeParse(req.body);
 if(!parsed.success)return res.status(400).json({error:'طلب المحتوى أو المراجع غير صالحة.'});
 const who=req.ip||'local';const now=Date.now();const recent=(briefCalls.get(who)||[]).filter(at=>now-at<10*60_000);
 if(recent.length>=10)return res.status(429).json({error:'بلغت الحد المؤقت: 10 مسودات خلال 10 دقائق.'});
 briefCalls.set(who,[...recent,now]);
 try{res.json(await generateCreativeBrief(parsed.data));}
 catch(error){res.status(502).json({error:error instanceof Error?error.message:'تعذّر إعداد المحتوى.'});}
});
app.post('/api/ai/creative-edit',requirePermission('design.free'),requireAiBudget,async(req,res)=>{
 const parsed=creativeEditRequest.safeParse(req.body);
 if(!parsed.success)return res.status(400).json({error:'طلب التعديل غير صالح.'});
 const who=req.ip||'local';const now=Date.now();const recent=(briefCalls.get(who)||[]).filter(at=>now-at<10*60_000);
 if(recent.length>=10)return res.status(429).json({error:'بلغت الحد المؤقت: 10 طلبات ذكاء اصطناعي خلال 10 دقائق.'});
 briefCalls.set(who,[...recent,now]);
 try{res.json(await applyCreativeCommand(parsed.data));}
 catch(error){res.status(502).json({error:error instanceof Error?error.message:'تعذّر تعديل التصميم.'});}
});
app.post('/api/ai/post-image',requirePermission('design.free'),requireAiBudget,async(req,res)=>{
 if(!process.env.OPENAI_API_KEY?.trim())return res.status(503).json({error:'أضف OPENAI_API_KEY على الخادم لتوليد الصور.'});
 const parsed=imageRequest.safeParse(req.body);
 if(!parsed.success)return res.status(400).json({error:'وصف الصورة أو المقاس غير صالح.'});
 const who=req.ip||'local';const now=Date.now();const recent=(imageCalls.get(who)||[]).filter(at=>now-at<10*60_000);
 if(recent.length>=3)return res.status(429).json({error:'بلغت الحد المؤقت: 3 صور خلال 10 دقائق.'});
 imageCalls.set(who,[...recent,now]);
 try{res.json(await generatePostImage(parsed.data.subject,parsed.data.size,process.env,parsed.data.referenceImageDataUrl,parsed.data.count,parsed.data.objective,parsed.data.direction));}
 catch(error){res.status(502).json({error:error instanceof Error?error.message:'تعذّر توليد الصورة.'});}
});
const fullCreativeCalls=new Map<string,number[]>();
// Photos for a design to follow: a person (kept exactly), a document such as a certificate (shown as it is) or any photo.
const followPhotos=z.array(z.object({label:z.string().max(80),kind:z.enum(['person','document','photo']).optional(),dataUrl:z.string().max(8_000_000).regex(/^data:image\/(png|jpeg|webp);base64,/)})).max(3).optional();
const fullCreativeRequest=z.object({prompt:z.string().trim().min(5).max(2000),format:z.enum(['feed','square','story','landscape','video']).default('feed'),directions:z.number().int().min(1).max(2).default(1),templateId:z.string().uuid().optional(),
 settings:z.object({theme:z.enum(['auto',...THEME_IDS]).optional(),creativity:z.enum(['safe','balanced','experimental']).optional(),imageStyle:z.enum(['auto','photo','graphic']).optional(),detail:z.enum(['auto','minimal','detailed']).optional(),referenceStrength:z.enum(['loose','balanced','strong']).optional()}).optional(),
 engine:z.enum(['skills','legacy']).optional(),
 objective:z.enum(['course_launch','course_schedule','certificate','education','event','general']).optional(),
 // Images, PDFs and text attached on the Create page (up to 6, 2 MB each before base64).
 attachments:z.array(z.object({name:z.string().max(200),mime:z.string().max(100),dataUrl:z.string().max(2_800_000).regex(/^data:[\w.+/-]+;base64,/)})).max(6).optional(),
 // The campaign the post belongs to: its slogan shapes the copy and its stamp is placed on the design.
 campaignId:z.string().uuid().optional(),
 // A design to follow: a library design or the user's own file; the post is made as the same design with new words and photos.
 followDesign:z.union([z.object({templateId:z.string().max(60),surface:z.enum(['light','blue']).optional(),
  // Photos the person uploaded on the template (an instructor's photo): the AI design uses them as they are.
  photos:followPhotos,
  // The design choices set on the template screen (idea, photo frame, background, tag).
  settings:z.record(z.string().max(30),z.string().max(40)).optional()}),
  // The person's own design: improved by default (a stronger post in its spirit), or redrawn the same with new words; with their photos too.
  z.object({name:z.string().max(200),dataUrl:z.string().max(8_000_000).regex(/^data:image\/(png|jpeg|webp);base64,/),mode:z.enum(['improve','same']).optional(),photos:followPhotos})]).optional(),
 // Facts of a course picked on either screen (date, time, place, link): usable on the post, not required.
 facts:z.string().max(2000).optional(),
 // The course name typed or picked on either screen: it must show on the post exactly as written.
 course:z.string().trim().max(160).optional(),
 // The logo picked on the Create page for every size: the official logo or the older «ENGO | SOFT» lockup.
 logoKit:z.enum(['official','engo-soft-old']).optional()});
const OBJECTIVE_TEXT={course_launch:'Course announcement',course_schedule:'Course schedule',certificate:'Certificate or achievement',education:'Educational content',event:'Event or occasion',general:'General post'} as const;
const localOnly=(res:express.Response)=>{if(!process.env.OPENAI_API_KEY?.trim()){res.status(503).json({error:'أضف OPENAI_API_KEY على الخادم.'});return true;}return false;};
const limited=(req:express.Request,res:express.Response)=>{const who=req.ip||'local';const now=Date.now();const recent=(fullCreativeCalls.get(who)||[]).filter(at=>now-at<10*60_000);if(recent.length>=6){res.status(429).json({error:'بلغت الحد المؤقت: 6 طلبات تصميم خلال 10 دقائق.'});return true;}fullCreativeCalls.set(who,[...recent,now]);return false;};
app.post('/api/ai/full-creative',requirePermission('design.free'),requireAiBudget,async(req,res)=>{
 if(localOnly(res))return;
 const parsed=fullCreativeRequest.safeParse(req.body);if(!parsed.success)return res.status(400).json({error:'اكتب وصف المنشور (5 أحرف على الأقل).'});
 if(limited(req,res))return;
 const template=parsed.data.templateId?await getTemplate(parsed.data.templateId):undefined;if(template)await countTemplateUse(template.id);
 const campaign=parsed.data.campaignId?await campaignIdentity(parsed.data.campaignId):undefined;
 if(parsed.data.campaignId&&!campaign)return res.status(400).json({error:'الحملة غير موجودة أو مؤرشفة.'});
 const requestId=randomUUID();
 const followDesign=parsed.data.followDesign?await resolveFollowDesign(parsed.data.followDesign,requestId):undefined;
 if(parsed.data.followDesign&&!followDesign)return res.status(400).json({error:'التصميم اللي اخترته مش موجود أو الملف مش صورة.'});
 // A library design with a campaign stamp keeps the exact stamp file when no campaign was picked.
 const stamped=campaign??(parsed.data.followDesign&&'templateId' in parsed.data.followDesign?templateCampaign(parsed.data.followDesign.templateId):undefined);
 const job=startJob('generate',req.user!.id,(setStage)=>generateFullCreative({...parsed.data,followDesign,campaign:stamped,objective:parsed.data.objective&&OBJECTIVE_TEXT[parsed.data.objective],style:template?.style,requestId,ownerId:req.user!.id},process.env,setStage),requestId);
 res.status(202).json({jobId:job.id,requestId});
});
app.post('/api/ai/full-creative/:requestId/adapt',requirePermission('design.free'),requireAiBudget,async(req,res)=>{
 if(localOnly(res))return;
 // `format` is a master format or any publishing size (`x-header`, `instagram-grid`…); the master is recomposed, never stretched.
 const parsed=z.object({directionId:z.string().regex(/^d\d$/),format:z.string().max(40).refine(isCanvasTarget),contentId:z.string().uuid().optional()}).safeParse(req.body);if(!parsed.success)return res.status(400).json({error:'طلب التحويل غير صالح.'});
 let run;try{run=loadFullCreativeRun(String(req.params.requestId));}catch{return res.status(404).json({error:'التصميم غير موجود.'});}
 // The designer, or anyone who may edit the post that carries this design.
 const post=parsed.data.contentId?await getContent(parsed.data.contentId):undefined;
 const viaPost=Boolean(post&&post.creative?.requestId===run.requestId&&canEdit(req.user!,post));
 if(run.request.ownerId!==req.user!.id&&!viaPost)return res.status(404).json({error:'التصميم غير موجود.'});
 if(limited(req,res))return;
 const job=startJob('adapt',req.user!.id,async(setStage)=>{await adaptFullCreative(run,parsed.data.directionId,parsed.data.format,process.env,setStage);return run;},run.requestId);
 res.status(202).json({jobId:job.id});
});
/** Mark-and-edit on the Create page: the painted part of a finished design is repainted as asked; nothing else changes. */
const markEditRequest=z.object({directionId:z.string().regex(/^d\d(-[a-z0-9-]+)?$/).max(60),instruction:z.string().trim().min(3).max(600),mask:z.string().max(12_000_000).regex(/^data:image\/(png|webp);base64,/)});
const ownRun=(req:express.Request,res:express.Response)=>{let run;try{run=loadFullCreativeRun(String(req.params.requestId));}catch{res.status(404).json({error:'التصميم غير موجود.'});return null;}if(run.request.ownerId!==req.user!.id){res.status(404).json({error:'التصميم غير موجود.'});return null;}return run;};
app.post('/api/ai/runs/:requestId/edit',requirePermission('design.free'),requireAiBudget,async(req,res)=>{
 if(localOnly(res))return;
 const parsed=markEditRequest.safeParse(req.body);if(!parsed.success)return res.status(400).json({error:'حدّد الجزء اللي عايز تعدّله واكتب التعديل (3 أحرف على الأقل).'});
 const run=ownRun(req,res);if(!run)return;
 if(!run.results.some(r=>r.directionId===parsed.data.directionId&&r.imagePath))return res.status(404).json({error:'الصورة دي مش موجودة.'});
 if(limited(req,res))return;
 const drawing=Buffer.from(parsed.data.mask.slice(parsed.data.mask.indexOf(',')+1),'base64');
 const job=startJob('edit',req.user!.id,(setStage)=>editRunResult({requestId:run.requestId,directionId:parsed.data.directionId,instruction:parsed.data.instruction,drawing,onProgress:setStage}),run.requestId);
 res.status(202).json({jobId:job.id});
});
app.post('/api/ai/runs/:requestId/undo',requirePermission('design.free'),(req,res)=>{
 const parsed=z.object({directionId:z.string().regex(/^d\d(-[a-z0-9-]+)?$/).max(60)}).safeParse(req.body);if(!parsed.success)return res.status(400).json({error:'طلب غير صالح.'});
 const run=ownRun(req,res);if(!run)return;
 try{res.json(toPublicRun(undoRunEdit(run.requestId,parsed.data.directionId)));}catch(error){res.status(409).json({error:error instanceof Error?error.message:'تعذّر التراجع.'});}
});
app.get('/api/ai/jobs/:id',(req,res)=>{const job=getJob(String(req.params.id));res.setHeader('Cache-Control','no-store');if(!job||job.ownerId!==req.user!.id)return res.status(404).json({error:'المهمة غير موجودة؛ ربما أعيد تشغيل الخادم.'});res.json(job);});
/** Developer view of a run: every design decision, the compiled prompts, the critic and the repairs. Admins and approvers only. */
app.get('/api/ai/runs/:requestId/design',(req,res)=>{
 if(!userCan(req.user!,'content.approve'))return res.status(404).json({error:'التصميم غير موجود.'});
 let run;try{run=loadFullCreativeRun(String(req.params.requestId));}catch{return res.status(404).json({error:'التصميم غير موجود.'});}
 res.setHeader('Cache-Control','no-store');
 res.json({versions:run.versions,engine:run.brief.engine??null,directions:run.brief.directions.map(d=>({id:d.id,name:d.name,theme:d.theme??null,logo:{mark:d.logoMark??null,corner:d.logoCorner??null},plan:d.engine??null})),
  results:run.results.map(r=>({directionId:r.directionId,prompt:r.prompt,critique:r.inspection.critique??null,repairs:r.inspection.repairs??[],refinements:r.refinements??[],scores:r.inspection.scores,verdict:r.inspection.verdict,logo:r.logo,problems:r.problems}))});
});
/** A finished run, reopened from disk: after leaving the Create page, from a notification, or after a restart. */
app.get('/api/ai/runs/:requestId',(req,res)=>{
 let run;try{run=loadFullCreativeRun(String(req.params.requestId));}catch{return res.status(404).json({error:'التصميم غير موجود.'});}
 const owner=run.request.ownerId;
 if(owner!==req.user!.id&&!userCan(req.user!,'content.approve'))return res.status(404).json({error:'التصميم غير موجود.'});
 res.setHeader('Cache-Control','no-store');
 res.json(toPublicRun(run));
});
app.get('/api/creatives/:requestId/:file',(req,res)=>{
 const id=String(req.params.requestId),file=String(req.params.file);
 // Masters (d1), master formats (d1-story, d1-video) and publishing sizes (d1-x-header); never the logo-free *-raw originals.
 if(!/^[0-9a-f-]{36}$/.test(id)||!/^d\d(-[a-z0-9-]+)?\.png$/.test(file)||file.endsWith('-raw.png'))return res.status(404).end();
 res.sendFile(mediaDir('creatives',id,file),{headers:{'Cache-Control':'private, max-age=3600'}},(error)=>{if(error&&!res.headersSent)res.status(404).end();});
});
app.get('/api/dashboard',async(req,res)=>{
 const now=new Date();const [posts,plans,alerts,connectors,website,websitePages,audience]=await Promise.all([getObserved(),getPlans(),getAlerts(),getConnectorStatuses(),getWebsiteDaily(),getWebsitePages(),getAudience()]);const grace=Number(process.env.ALERT_GRACE_MINUTES)||15;
 const enriched=plans.map(plan=>({...plan,computedState:planState(plan,posts,now,grace)}));
 const enrichedPosts=posts.map(post=>({...post,engagementRate:engagementRate(post)}));
 res.setHeader('Cache-Control','no-store');
 res.json({generatedAt:now.toISOString(),timeZone:process.env.BUSINESS_TIME_ZONE||'Africa/Cairo',posts:userCan(req.user!,'analytics.view')?enrichedPosts:[],plans:userCan(req.user!,'plans.view_all')||userCan(req.user!,'content.schedule')||userCan(req.user!,'content.create')?enriched:[],alerts:userCan(req.user!,'analytics.view')?alerts:[],connectors:userCan(req.user!,'analytics.view')||userCan(req.user!,'connections.manage')?connectors:[],website:userCan(req.user!,'analytics.view')?website:[],websitePages:userCan(req.user!,'analytics.view')?websitePages:[],audience:userCan(req.user!,'analytics.view')?audience:[]});
});
const planStatus=z.enum(['draft','approved','scheduled','published','cancelled']);
const planSchema=z.object({
 id:z.string().uuid().optional(),platform:z.string().refine(isPlanPlatform),accountId:z.string().max(120).default(''),title:z.string().trim().min(1).max(300),caption:z.string().max(5000).default(''),scheduledAt:z.iso.datetime(),status:planStatus.default('scheduled'),permalink:z.string().max(1000).default(''),externalId:z.string().max(200).default(''),owner:z.string().max(120).default(''),contentType:z.string().max(60).default('post'),goal:z.enum(['','reach','engagement','leads','traffic']).default(''),campaign:z.string().max(120).default(''),notes:z.string().max(1000).default('')
});
const planPatchSchema=z.object({scheduledAt:z.iso.datetime().optional(),status:planStatus.optional(),permalink:z.string().max(1000).optional(),externalId:z.string().max(200).optional()}).strict();
const PROOF_REQUIRED='أضف رابط المنشور أو معرّفه لتأكيد النشر.';
app.post('/api/plans',requirePermission('content.schedule'),async(req,res)=>{
 const parsed=planSchema.safeParse(req.body);if(!parsed.success)return res.status(400).json({error:'بيانات المنشور غير صالحة.',issues:parsed.error.issues});
 if(missingPublishProof(parsed.data))return res.status(400).json({error:PROOF_REQUIRED});
 const old=parsed.data.id?await getPlan(parsed.data.id):undefined;
 const plan=newPlan({...old,...parsed.data,platform:parsed.data.platform as PlanPlatform,createdAt:old?.createdAt,sourceKey:old?.sourceKey});
 const saved=await savePlan(plan);
 await checkAlerts();
 res.json(saved);
});
app.patch('/api/plans/:id',requirePermission('content.schedule'),async(req,res)=>{
 const parsed=planPatchSchema.safeParse(req.body);if(!parsed.success)return res.status(400).json({error:'تعديل غير صالح.',issues:parsed.error.issues});
 const old=await getPlan(String(req.params.id));if(!old)return res.status(404).json({error:'المنشور غير موجود؛ ربما حُذف.'});
 const plan=applyPlanPatch(old,parsed.data);
 if(missingPublishProof(plan))return res.status(400).json({error:PROOF_REQUIRED,code:'proof_required'});
 const saved=await savePlan(plan);
 await checkAlerts();
 res.json(saved);
});
app.delete('/api/plans/:id',requirePermission('content.schedule'),async(req,res)=>res.json({deleted:await deletePlan(String(req.params.id))}));
app.post('/api/calendar/import',requirePermission('content.schedule'),express.raw({type:'application/octet-stream',limit:'8mb'}),async(req,res)=>{
 try{
  const filename=String(req.header('X-Filename')||'calendar.csv').slice(0,120);
  const data=await parseCalendar(req.body as Buffer,filename);
  if(!data.plans.length)return res.status(400).json({error:'لم يتم العثور على صفوف صالحة.',errors:data.errors});
  let imported=0;for(const plan of data.plans)if(await saveImportedPlan(plan))imported++;
  await checkAlerts();
  res.json({imported,duplicates:data.plans.length-imported,errors:data.errors});
 }catch{res.status(400).json({error:'تعذّر قراءة ملف الخطة. تأكد أن أول سطر فيه أسماء الأعمدة (التاريخ، الوقت، المنصة، العنوان)، وأن الخانة التي فيها أكثر من منصة مكتوبة بين علامتي تنصيص أو مفصولة بـ /.'});}
});
app.post('/api/sync',requirePermission('connections.manage'),async(_req,res)=>{try{res.json({results:await runSync()});}catch{res.status(502).json({error:'تعذّر مزامنة المصادر.'});}});
app.post('/api/alerts/check',async(_req,res)=>res.json({created:await checkAlerts()}));
app.post('/api/alerts/:id/dismiss',async(req,res)=>res.json({dismissed:await dismissAlert(String(req.params.id))}));
app.use('/api',(_req,res)=>res.status(404).json({error:'المسار غير موجود.'}));
const dist=resolve('dist');if(existsSync(dist)){
 app.use(express.static(dist));
 app.get('/{*path}',(_req,res)=>res.sendFile(resolve(dist,'index.html')));
}
// Tables first, then the first admin, then traffic: nothing reads the database before it is ready.
await initDb();
await seedBuiltinTemplates();
await seedCourseCatalog();
await recoverReferenceJobs();
const admin=await bootstrapAdmin();if(admin)console.log(`Created first admin ${admin.email}`);
app.listen(port,host,()=>console.log(`Mobde3 listening on http://${host}:${port} (${db.kind === 'pg' ? 'Postgres' : 'SQLite'})`));
// Designs a restart cut short (every deploy restarts the server) are finished from what was drawn, never lost.
void recoverInterruptedRuns().then((n)=>{if(n)console.log(`Recovered ${n} interrupted design run(s)`);}).catch((e)=>console.error('Design recovery failed:',e instanceof Error?e.message:e));
setTimeout(()=>{void runSync().catch(()=>{});},1500);
setInterval(()=>{void checkAlerts().catch(()=>{});},60_000).unref();
// Scheduled Facebook and Instagram publications go out within a minute of their time.
setInterval(()=>{void syncGoogleCalendars().catch(()=>{});},60_000).unref();
setInterval(()=>{void runDuePublications().catch(()=>{});},60_000).unref();
setInterval(()=>{void runCommentQueue().catch(()=>console.error('Social comment queue failed.'));},30_000).unref();
setInterval(()=>{void pollSocialComments().catch(()=>console.error('Social comment scan failed.'));},30_000).unref();
// Publications still processing are checked every minute, not only with the 30-minute sync: an Instagram Reel goes live
// only when this check sends media_publish after its container is ready.
let polling=false;
setInterval(()=>{if(polling)return;polling=true;void pollPendingJobs(true).catch(()=>{}).finally(()=>{polling=false;});},60_000).unref();
setInterval(()=>{void runSync().catch(()=>{});},30*60_000).unref();
setTimeout(()=>{void runStorageMaintenance().catch(()=>console.error('Storage maintenance stopped; review storage status.'));},10_000).unref();
setInterval(()=>{void runStorageMaintenance().catch(()=>console.error('Storage maintenance stopped; review storage status.'));},60*60_000).unref();
// The course library follows engosoft.com: once shortly after start, then daily.
const courseSync=()=>{void syncFromWebsite().then((r)=>console.log(`Course library synced from the website: ${r.added} added, ${r.updated} updated, ${r.hidden} hidden, ${r.total} in the library.`)).catch((e)=>console.error('Course library sync from the website failed:',e instanceof Error?e.message:e));};
setTimeout(courseSync,2*60_000).unref();
// The competitor radar runs once a day after 07:00 Riyadh; the check is cheap and repeats every 10 minutes.
const radar=()=>{void radarTick().catch((e)=>console.error('Competitor radar failed:',e instanceof Error?e.message:e));};
setTimeout(radar,3*60_000).unref();
setInterval(radar,10*60_000).unref();
setInterval(courseSync,24*3600_000).unref();
// Performance notifications (daily summary, best post, alerts, tips, ideas): each is sent once; checked every 10 minutes.
const insights=()=>{void insightsTick().catch((e)=>console.error('Performance notifications failed:',e instanceof Error?e.message:e));};
setTimeout(insights,4*60_000).unref();
setInterval(insights,10*60_000).unref();
