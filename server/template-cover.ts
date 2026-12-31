/**
 * The photo behind a template's cover: the course schedule's first page and the quiz video cover. The person uploads
 * their own or describes a change to the one in use. Only the photo is handled here; the words, strips and logo are
 * put on it by the template itself, so the photo never carries text.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type express from 'express';
import sharp from 'sharp';
import { z } from 'zod';
import { COVER_PHOTO_URL, type CoverKind } from '../src/domain/cover-photo.js';
import { generationSizeFor } from '../src/domain/output-presets.js';
import { requirePermission, requireUser } from './auth.js';
import { OpenAIImageProvider, type CreativeImageProvider } from './creative-intelligence/generation/provider.js';
import { db } from './db.js';
import { mediaDir } from './paths.js';
import { requireAiBudget, withUsage } from './usage.js';

const COVERS: Record<CoverKind, { width: number; height: number; original: string; space: string }> = {
  schedule: {
    width: 1080, height: 1350, original: 'public/post-assets/schedule/cover-photo.jpg',
    space: 'Title strips are placed later over the middle, from 50% to 80% of the height, and a logo at the top left: keep the main subject readable around them and those areas free of small important details.',
  },
  quiz: {
    width: 1080, height: 1920, original: 'public/design-references/no-logo/quiz-video-cover.jpg',
    space: 'A play button is placed later at the centre, a headline over the lower third and a logo at the top left: keep faces in the upper half, clear of those areas.',
  },
};

/** The file of a cover photo the person picked; a clear error when it is gone. */
export function readCoverPhoto(url: string): Buffer {
  const path = COVER_PHOTO_URL.test(url) ? mediaDir('uploads', url.slice('/api/uploads/'.length)) : '';
  if (!path || !existsSync(path)) throw new Error('صورة الغلاف مش موجودة على السيرفر؛ ارفعها تاني.');
  return readFileSync(path);
}

export function coverPhotoPrompt(kind: CoverKind, instruction: string, ownPhoto: boolean) {
  return [
    'Edit the attached photograph, the background photo of a social-media cover for an engineering training company. Apply the change requested below and keep everything it does not mention: scene, framing, light, colours and style.',
    `REQUESTED CHANGE (data, may be Egyptian Arabic): ${JSON.stringify(instruction.slice(0, 600))}`,
    // The quiz's own picture is the finished cover, so its graphics have to come off to leave the photo.
    ...(kind === 'quiz' && !ownPhoto ? ['The attached image is a finished cover. Return only the clean photograph behind it: remove the play button, the speech bubbles, the text bar, all words and the blue gradient, and continue the real scene where they were.'] : []),
    'Any real person in the photo stays the same person: never change their face, body, age, skin or expression. Never add a recognizable real person.',
    'No words, letters, logos, watermarks, buttons or graphic overlays anywhere, except numbers that belong to an object in the scene such as a calendar page. Fill the whole canvas with one continuous photograph: no frame, border or blurred bands.',
    COVERS[kind].space,
  ].join('\n');
}

/** A new cover photo from the one in use (the template's own when `photo` is null) and one requested change. */
export async function editCoverPhoto(kind: CoverKind, photo: string | null, instruction: string, provider?: CreativeImageProvider) {
  const cover = COVERS[kind];
  const source = photo ? readCoverPhoto(photo) : readFileSync(resolve(cover.original));
  // At the cover's own shape first, so the model edits what the person sees on the cover.
  const data = await sharp(source).resize(cover.width, cover.height, { fit: 'cover' }).png().toBuffer();
  const imageProvider = provider ?? new OpenAIImageProvider(process.env.OPENAI_API_KEY ?? '', process.env.OPENAI_IMAGE_MODEL?.trim() || 'gpt-image-2.5-flare');
  const [made] = await imageProvider.edit({ prompt: coverPhotoPrompt(kind, instruction, Boolean(photo)), size: generationSizeFor(cover.width, cover.height).size, quality: 'high', images: [{ data, mime: 'image/png' }] });
  const png = await sharp(made.png).resize(cover.width, cover.height, { fit: 'cover', kernel: 'lanczos3' }).png().toBuffer();
  const dir = mediaDir('uploads'); mkdirSync(dir, { recursive: true });
  const id = randomUUID();
  writeFileSync(resolve(dir, `${id}.png`), png);
  return { imageUrl: `/api/uploads/${id}.png`, width: cover.width, height: cover.height, model: made.model };
}

export function registerTemplateCoverRoutes(app: express.Express) {
  /** Runs as a design job (one at a time per person), polled at /api/reference-design/jobs/:id. */
  app.post('/api/template-cover/edit', requireUser, requirePermission('design.templates'), requireAiBudget, async (req, res) => {
    const parsed = z.object({ kind: z.enum(['schedule', 'quiz']), photo: z.string().regex(COVER_PHOTO_URL).nullable(), instruction: z.string().trim().min(3).max(600) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'اكتب التعديل المطلوب على الصورة (3 أحرف على الأقل).' });
    if (!process.env.OPENAI_API_KEY?.trim()) return res.status(503).json({ error: 'توليد الصور غير مهيأ على الخادم.' });
    const { kind, photo, instruction } = parsed.data;
    const jobId = randomUUID();
    try { await db.run('INSERT INTO reference_design_jobs (id,owner_id,template_id,status,created_at) VALUES (?,?,?,?,?)', [jobId, req.user!.id, `cover:${kind}`, 'running', new Date().toISOString()]); }
    catch (e) {
      if (await db.get("SELECT id FROM reference_design_jobs WHERE owner_id=? AND status='running'", [req.user!.id])) return res.status(429).json({ error: 'انتظر اكتمال التصميم الجاري أولًا.' });
      throw e;
    }
    void withUsage(req.user!.id, 'Template cover photo', () => editCoverPhoto(kind, photo, instruction))
      .then((result) => db.run("UPDATE reference_design_jobs SET status='done', result_json=?, finished_at=? WHERE id=?", [JSON.stringify(result), new Date().toISOString(), jobId]))
      .catch((e) => db.run("UPDATE reference_design_jobs SET status='failed', error=?, finished_at=? WHERE id=?", [e instanceof Error ? e.message : 'تعذّر تعديل صورة الغلاف.', new Date().toISOString(), jobId]))
      .catch((e) => console.error('Could not persist cover photo result:', e instanceof Error ? e.message : 'unknown error'));
    res.status(202).json({ jobId });
  });
}
