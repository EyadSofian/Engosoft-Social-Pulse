import { fitCaption } from './captions.js';
import type { Channel } from '../src/domain/shared.js';
import express from 'express';
import { randomUUID } from 'node:crypto';
import { publishingPreset } from '../src/domain/output-presets.js';
import { z } from 'zod';
import { DEPARTMENTS, ROLES } from '../src/domain/catalog.js';
import { CONTENT_STATUSES, type ContentStatus } from '../src/domain/content.js';
import { ALL_PERMISSIONS, type Permission } from '../src/domain/users.js';
import { GOALS, type Goal } from '../src/domain/goals.js';
import {
  checkLogin, clearFailedLogins, createSession, createUser, endSession, isDepartment, isRole, listUsers, loginBlocked, maskEmail, normalizeEmail,
  readCookie, recordFailedLogin, requirePermission, requireUser, SESSION_COOKIE, updateUser, userCan, getUser, type AuthUser,
} from './auth.js';
import {
  addComment, addVersion, allowedMoves, reopenContent, canEdit, canEditCaptions, canSee, contentIsMutable, createContent, getContent, listContent, listEvents, listVersions, setContentSize, setReelCovers, transition, updateContent, WorkspaceError, type StoredContent,
} from './workspace.js';
import { db, defineSchema } from './db.js';
import { notifyContent } from './notify.js';
import { getTemplate } from './svg-templates.js';
import { COVER_PHOTO_URL } from '../src/domain/cover-photo.js';

const CHANNELS = ['facebook', 'instagram', 'whatsapp', 'linkedin', 'x', 'tiktok', 'snapchat', 'youtube', 'website'] as const;
const creativeUrl = z.string().regex(/^\/api\/creatives\/[0-9a-f-]{36}\/[a-z0-9.-]+\.png$|^\/api\/studio\/[0-9a-f-]{36}\.png$|^\/api\/uploads\/[0-9a-f-]{36}\.png$/);
const svgTemplateRef = z.object({ id: z.string().uuid(), values: z.record(z.string().max(40), z.string().max(2000)), format: z.enum(['feed', 'square', 'story', 'landscape']).optional(), context: z.string().max(800).optional(), outputPreset: z.string().max(80).optional(), idea: z.string().max(2000).optional(), direction: z.string().max(1000).optional(), logoKit: z.enum(['official', 'engo-soft-old']).optional(), photo: z.string().regex(COVER_PHOTO_URL).optional() });
const scheduleRef = z.object({ title: z.string().max(60), highlight: z.string().max(40), defaultCity: z.string().max(40), cover: z.boolean().optional(), coverPhoto: z.string().regex(COVER_PHOTO_URL).optional(), rows: z.array(z.object({ course: z.string().max(120), date: z.string().max(10), time: z.string().max(5), mode: z.enum(['online', 'offline']), city: z.string().max(40) })).max(80) });
const reelCover = z.object({ url: creativeUrl, timestampMs: z.number().int().min(0).max(3_600_000).optional() });
const reelCovers = z.partialRecord(z.enum(CHANNELS), reelCover);
const creativeRef = z.object({ reelCover: reelCover.optional(), reelCovers: reelCovers.optional(), requestId: z.string().max(60), directionId: z.string().max(40), imageUrl: creativeUrl, storyUrl: creativeUrl.optional(), landscapeUrl: creativeUrl.optional(), youtubeUrl: creativeUrl.optional(), sizes: z.record(z.string().max(40).refine((id) => Boolean(publishingPreset(id))), creativeUrl).optional(), model: z.string().max(60).optional(), directionName: z.string().max(200).optional(), svgTemplate: svgTemplateRef.optional(),
  // A course schedule: every page per format (a carousel), and the rows so it can be drawn again.
  pages: z.object({ feed: z.array(creativeUrl).max(12), square: z.array(creativeUrl).max(12), story: z.array(creativeUrl).max(12) }).partial().optional(),
  schedule: scheduleRef.optional() });
const captions = z.partialRecord(z.enum(CHANNELS), z.string().max(5000));

const postPlan = { goal: z.enum(GOALS as [Goal, ...Goal[]]).nullable().optional(), plannedFor: z.iso.datetime().nullable().optional(), slotId: z.string().max(80).nullable().optional() };

/** Which of the three ways a post's design was made; each way is its own permission. */
type DesignWay = 'template' | 'upload' | 'ai' | 'reel';
const designWay = (creative: z.infer<typeof creativeRef> | null): DesignWay => creative?.requestId === 'reel' ? 'reel' : creative?.svgTemplate || creative?.schedule || creative?.requestId === 'brand-template' ? 'template' : creative?.imageUrl.startsWith('/api/uploads/') ? 'upload' : 'ai';
const WAY_PERMISSION: Record<DesignWay, Permission> = { template: 'design.templates', upload: 'design.upload', ai: 'design.free', reel: 'design.video' };
const WAY_REFUSAL: Record<DesignWay, string> = { template: 'استخدام القوالب ليس ضمن صلاحياتك.', upload: 'رفع التصميمات الجاهزة ليس ضمن صلاحياتك.', ai: 'التصميم بالذكاء الاصطناعي ليس ضمن صلاحياتك؛ استخدم قالبًا جاهزًا.', reel: 'رفع الريلز والفيديو ليس ضمن صلاحياتك.' };

const publicUser = (user: AuthUser) => ({ id: user.id, name: user.name, email: user.email, role: user.role, departmentId: user.departmentId, title: user.title, status: user.status, lastActiveAt: user.lastActiveAt, permissionOverrides: user.permissionOverrides });
const withMoves = (user: AuthUser) => (item: StoredContent) => ({ ...item, moves: allowedMoves(user, item), editable: canEdit(user, item) && contentIsMutable(item), captionsEditable: canEditCaptions(user, item), canSchedule: userCan(user, 'content.schedule'), canPublish: userCan(user, 'content.publish'),
  /** An approved or scheduled post this person may send back for changes. */
  canReopen: ['approved', 'scheduled'].includes(item.status) && (canEdit(user, item) || item.ownerId === user.id || userCan(user, 'content.approve')) });

async function checkTemplate(ref: z.infer<typeof svgTemplateRef>) {
  if (ref.outputPreset && (!publishingPreset(ref.outputPreset) || publishingPreset(ref.outputPreset)!.format !== ref.format)) throw new WorkspaceError(400, 'مقاس النشر غير صالح أو لا يطابق التصميم.');
  const template = await getTemplate(ref.id);
  if (!template) throw new WorkspaceError(400, 'القالب غير موجود؛ اختر قالبًا من المكتبة.');
  if (Object.keys(ref.values).some((key) => !template.fields.some((field) => field.key === key))) throw new WorkspaceError(400, 'حقول القالب غير صالحة.');
  for (const field of template.fields.filter((f) => f.type === 'image')) {
    const value = ref.values[field.key];
    if (value && !/^\/post-assets\/[a-z0-9-]+\.(jpg|png|webp)$|^\/api\/uploads\/[a-f0-9-]{36}\.png$/.test(value)) throw new WorkspaceError(400, 'استخدم صورة مرفوعة داخل القالب.');
  }
}

function fail(res: express.Response, error: unknown) {
  if (error instanceof WorkspaceError) return res.status(error.status).json({ error: error.message });
  if (error instanceof z.ZodError) return res.status(400).json({ error: 'البيانات غير صالحة.' });
  return res.status(400).json({ error: error instanceof Error ? error.message : 'حدث خطأ.' });
}

export function registerAuthRoutes(app: express.Express) {
  app.post('/api/auth/login', async (req, res) => {
    // Phones add a trailing space or capital letter to emails; normalise before validating.
    const parsed = z.object({ email: z.string().max(200).transform(normalizeEmail).pipe(z.string().email()), password: z.string().min(1).max(200) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'اكتب بريدًا إلكترونيًا صحيحًا وكلمة المرور.' });
    const key = `${parsed.data.email}|${req.ip}`;
    if (loginBlocked(key)) return res.status(429).json({ error: 'محاولات كثيرة خاطئة. انتظر ربع ساعة، أو اطلب من المسؤول إعادة تعيين كلمة المرور (يُلغي الانتظار فورًا).' });
    const result = await checkLogin(parsed.data.email, parsed.data.password);
    if ('failure' in result) {
      console.warn(`[auth] login failed for ${maskEmail(parsed.data.email)}: ${result.failure}`);
      // A suspended account is named only to someone who knows its password.
      if (result.failure === 'suspended') return res.status(403).json({ error: 'هذا الحساب موقوف. تواصل مع مسؤول النظام لتفعيله.', code: 'suspended' });
      recordFailedLogin(key);
      const arabicKeyboard = /[\u0621-\u064A]/.test(parsed.data.password);
      return res.status(401).json({ error: arabicKeyboard ? 'كلمة المرور غير صحيحة، ويبدو أن لوحة المفاتيح على العربية. حوّلها إلى الإنجليزية وحاول مجددًا.' : 'البريد الإلكتروني أو كلمة المرور غير صحيحة.' });
    }
    clearFailedLogins(key);
    const session = await createSession(result.user.id);
    res.cookie(SESSION_COOKIE, session.token, { httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/', expires: new Date(session.expiresAt) });
    res.json({ user: publicUser(result.user) });
  });
  app.post('/api/auth/logout', async (req, res) => {
    const token = readCookie(req, SESSION_COOKIE);
    if (token) await endSession(decodeURIComponent(token));
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    res.json({ ok: true });
  });
  app.get('/api/auth/me', requireUser, async (req, res) => {
    const user = req.user!;
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      user: publicUser(user),
      permissions: ALL_PERMISSIONS.filter((p) => userCan(user, p)),
      roles: Object.values(ROLES).map((r) => ({ id: r.id, name: r.name, description: r.description, permissions: r.permissions })),
      departments: DEPARTMENTS.map((d) => ({ id: d.id, name: d.name })),
    });
  });
}

defineSchema(`CREATE TABLE IF NOT EXISTS permission_changes (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, actor_id TEXT NOT NULL, overrides_json TEXT NOT NULL, created_at TEXT NOT NULL)`);

export function registerWorkspaceRoutes(app: express.Express) {
  app.get('/api/permissions', requireUser, requirePermission('users.manage'), async (_req, res) => {
    res.json({ roles: Object.values(ROLES), permissions: ALL_PERMISSIONS, users: (await listUsers()).map(publicUser) });
  });
  app.patch('/api/users/:id/permissions', requireUser, requirePermission('users.manage'), async (req, res) => {
    const parsed = z.object({ overrides: z.partialRecord(z.enum(ALL_PERMISSIONS as [Permission, ...Permission[]]), z.boolean()) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'اختر صلاحيات صالحة.' });
    const target = await getUser(String(req.params.id));
    if (!target) return res.status(404).json({ error: 'المستخدم غير موجود.' });
    if (target.id === req.user!.id || target.role === 'admin') return res.status(400).json({ error: 'صلاحيات حساب المسؤول محمية؛ عدّل المستخدمين الآخرين.' });
    await db.run('UPDATE users SET permission_overrides=? WHERE id=?', [JSON.stringify(parsed.data.overrides), target.id]);
    await db.run('INSERT INTO permission_changes (id,user_id,actor_id,overrides_json,created_at) VALUES (?,?,?,?,?)', [randomUUID(), target.id, req.user!.id, JSON.stringify(parsed.data.overrides), new Date().toISOString()]);
    res.json(publicUser((await getUser(target.id))!));
  });

  app.get('/api/users', requireUser, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const all = await listUsers();
    res.json(userCan(req.user!, 'users.manage') ? all.map(publicUser) : all.filter((u) => u.status === 'active').map((u) => ({ id: u.id, name: u.name, departmentId: u.departmentId, role: u.role })));
  });
  const userInput = z.object({ email: z.string().max(200).transform(normalizeEmail).pipe(z.string().email()), name: z.string().trim().min(2).max(120), role: z.string().refine(isRole), departmentId: z.string().refine(isDepartment).nullable(), title: z.string().max(120).optional(), password: z.string().min(10).max(200) });
  app.post('/api/users', requireUser, requirePermission('users.manage'), async (req, res) => {
    try {
      const input = userInput.parse(req.body);
      res.status(201).json(publicUser(await createUser({ ...input, role: input.role as never, departmentId: input.departmentId as never })));
    } catch (error) {
      if (error instanceof Error && /UNIQUE|duplicate key/i.test(error.message)) return res.status(409).json({ error: 'هذا البريد الإلكتروني مستخدم بالفعل.' });
      if (error instanceof z.ZodError) {
        const field = String(error.issues[0]?.path[0] ?? '');
        return res.status(400).json({ error: field === 'email' ? 'البريد الإلكتروني غير صحيح.' : field === 'password' ? 'كلمة المرور 10 أحرف على الأقل.' : field === 'name' ? 'اكتب الاسم (حرفان على الأقل).' : 'البيانات غير صالحة.' });
      }
      fail(res, error);
    }
  });
  app.patch('/api/users/:id', requireUser, requirePermission('users.manage'), async (req, res) => {
    try {
      const patch = userInput.omit({ email: true }).partial().extend({ status: z.enum(['active', 'suspended']).optional() }).parse(req.body);
      if (req.params.id === req.user!.id && (patch.status === 'suspended' || (patch.role && patch.role !== 'admin'))) return res.status(400).json({ error: 'لا يمكنك إيقاف حسابك أو تغيير دوره.' });
      const user = await updateUser(String(req.params.id), patch as never);
      if (!user) return res.status(404).json({ error: 'المستخدم غير موجود.' });
      res.json(publicUser(user));
    } catch (error) { fail(res, error); }
  });

  app.get('/api/content', requireUser, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json((await listContent(req.user!)).map(withMoves(req.user!)));
  });
  app.post('/api/content', requireUser, requirePermission('content.create'), async (req, res) => {
    try {
      const input = z.object({ title: z.string().trim().min(2).max(300), channels: z.array(z.enum(CHANNELS)).min(1).max(8), captions: captions.default({}), creative: creativeRef.nullable(), templateId: z.string().max(80).nullable().optional(), ...postPlan }).parse(req.body);
      const way = designWay(input.creative);
      if (!userCan(req.user!, WAY_PERMISSION[way])) return res.status(403).json({ error: WAY_REFUSAL[way], code: 'forbidden' });
      if (input.creative?.svgTemplate) await checkTemplate(input.creative.svgTemplate);
      // New posts start within each platform's rules (hashtag count, links, length).
      const fitted = Object.fromEntries(Object.entries(input.captions).map(([c, text]) => [c, text ? fitCaption(c as Channel, text) : text]));
      const item = await createContent(req.user!, { ...input, captions: fitted });
      void notifyContent(req.user!, item, 'created');
      res.status(201).json(withMoves(req.user!)(item));
    } catch (error) { fail(res, error); }
  });
  app.get('/api/content/:id', requireUser, async (req, res) => {
    const item = await getContent(String(req.params.id));
    if (!item || !canSee(req.user!, item)) return res.status(404).json({ error: 'المحتوى غير موجود.' });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ...withMoves(req.user!)(item), versions: await listVersions(item.id), events: await listEvents(item.id) });
  });
  app.patch('/api/content/:id', requireUser, async (req, res) => {
    try {
      const patch = z.object({ title: z.string().trim().min(2).max(300).optional(), channels: z.array(z.enum(CHANNELS)).min(1).max(8).optional(), captions: captions.optional(), goal: postPlan.goal, plannedFor: postPlan.plannedFor }).parse(req.body);
      res.json(withMoves(req.user!)(await updateContent(req.user!, String(req.params.id), patch)));
    } catch (error) { fail(res, error); }
  });
  app.put('/api/content/:id/reel-covers', requireUser, requirePermission('design.video'), async (req, res) => {
    try {
      const input = z.object({ cover: reelCover, covers: reelCovers }).parse(req.body);
      const saved = await setReelCovers(req.user!, String(req.params.id), input.cover, input.covers);
      res.json(withMoves(req.user!)(saved));
    } catch (error) { fail(res, error); }
  });
  app.post('/api/content/:id/transition', requireUser, async (req, res) => {
    try {
      const input = z.object({ to: z.enum(CONTENT_STATUSES as [ContentStatus, ...ContentStatus[]]), note: z.string().max(2000).optional(), scheduledAt: z.iso.datetime().optional() }).parse(req.body);
      const item = await transition(req.user!, String(req.params.id), input.to, input);
      void notifyContent(req.user!, item, input.to);
      res.json(withMoves(req.user!)(item));
    } catch (error) { fail(res, error); }
  });
  app.post('/api/content/:id/reopen', requireUser, async (req, res) => {
    try {
      const { note } = z.object({ note: z.string().trim().min(1).max(2000) }).parse(req.body);
      res.json(withMoves(req.user!)(await reopenContent(req.user!, String(req.params.id), note)));
    } catch (error) { fail(res, error); }
  });
  app.post('/api/content/:id/comments', requireUser, async (req, res) => {
    try {
      const { body } = z.object({ body: z.string().trim().min(1).max(2000) }).parse(req.body);
      await addComment(req.user!, String(req.params.id), body);
      res.status(201).json({ events: await listEvents(String(req.params.id)) });
    } catch (error) { fail(res, error); }
  });
  /** The post's design at one more publishing size (made with AI or fitted), or null to remove it. */
  app.post('/api/content/:id/sizes', requireUser, async (req, res) => {
    try {
      const input = z.object({ presetId: z.string().max(40).refine((id) => Boolean(publishingPreset(id))), imageUrl: creativeUrl.nullable() }).parse(req.body);
      res.json(withMoves(req.user!)(await setContentSize(req.user!, String(req.params.id), input.presetId, input.imageUrl)));
    } catch (error) { fail(res, error); }
  });
  app.post('/api/content/:id/versions', requireUser, async (req, res) => {
    try {
      const item = await getContent(String(req.params.id));
      if (!item || !canEdit(req.user!, item)) return res.status(404).json({ error: 'المحتوى غير موجود.' });
      const input = z.object({ imageUrl: creativeUrl, storyUrl: creativeUrl.nullable().default(null), studio: z.unknown().optional().refine((v) => !(v && typeof v === 'object' && 'svgTemplate' in v) || svgTemplateRef.safeParse((v as { svgTemplate: unknown }).svgTemplate).success), note: z.string().max(300).default('Studio edit') }).parse(req.body);
      const fromTemplate = Boolean(input.studio && typeof input.studio === 'object' && 'svgTemplate' in input.studio);
      if (!userCan(req.user!, fromTemplate ? 'design.templates' : 'design.free')) return res.status(403).json({ error: fromTemplate ? WAY_REFUSAL.template : WAY_REFUSAL.ai, code: 'forbidden' });
      if (input.studio && typeof input.studio === 'object' && 'svgTemplate' in input.studio) await checkTemplate(svgTemplateRef.parse(input.studio.svgTemplate));
      res.status(201).json(await addVersion(req.user!, item.id, { ...input, studio: input.studio ?? null }));
    } catch (error) { fail(res, error); }
  });
}
