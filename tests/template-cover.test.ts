/** The cover photo of the schedule and the quiz: swapped by upload or by a described change; everything else stays. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';

process.env.DATA_FILE = join(mkdtempSync(join(tmpdir(), 'cover-db-')), 'db.sqlite');
process.env.MEDIA_DIR = mkdtempSync(join(tmpdir(), 'cover-media-'));
const { mediaDir } = await import('../server/paths');
const { renderSchedule, renderScheduleCover } = await import('../server/course-schedule');
const { coverPhotoPrompt, editCoverPhoto, readCoverPhoto } = await import('../server/template-cover');
const { referencePrompt, renderReferenceDesign } = await import('../server/reference-designs');
const { builtinTemplates } = await import('../server/builtin-templates');
const { QUIZ_COVER, hasCoverPhoto } = await import('../src/domain/cover-photo');
type EditRequest = import('../server/creative-intelligence/generation/provider').ImageEditRequest;

const id = '11111111-1111-4111-8111-111111111111', url = `/api/uploads/${id}.png`;
mkdirSync(mediaDir('uploads'), { recursive: true });
// A wide photo, so fitting it to the cover shape is part of the check.
writeFileSync(mediaDir('uploads', `${id}.png`), await sharp({ create: { width: 1600, height: 900, channels: 3, background: '#00a000' } }).png().toBuffer());
const meanAt = async (png: Buffer, left: number, top: number) => (await sharp(await sharp(png).extract({ left, top, width: 20, height: 20 }).toBuffer()).stats()).channels.map((c) => c.mean);
const fake = (calls: EditRequest[]) => ({ name: 'test', model: 'test', generate: async () => { throw new Error('must edit'); }, edit: async (request: EditRequest) => {
  calls.push(request);
  const [width, height] = request.size.split('x').map(Number);
  return [{ png: await sharp({ create: { width, height, channels: 3, background: '#aa0000' } }).png().toBuffer(), model: 'test', size: request.size, quality: request.quality, latencyMs: 1 }];
} });

test('the picked photo fills the schedule cover at every size, and the title strips stay', async () => {
  for (const [format, size, y] of [['feed', [1080, 1350], 600], ['square', [1080, 1080], 450], ['story', [1080, 1920], 900]] as const) {
    const png = await renderScheduleCover({ format, highlight: 'شهر يناير', photo: url });
    const meta = await sharp(png).metadata();
    assert.deepEqual([meta.width, meta.height], size, format);
    const [r, g, b] = await meanAt(png, 1000, y);
    assert.ok(g > 130 && r < 40 && b < 40, `${format}: the green photo shows, got ${r}/${g}/${b}`);
  }
  const original = await renderScheduleCover({ format: 'feed', highlight: 'شهر يناير' });
  const own = await renderScheduleCover({ format: 'feed', highlight: 'شهر يناير', photo: url });
  // Inside the blue strip, clear of its words.
  assert.deepEqual((await meanAt(own, 860, 745)).map(Math.round), (await meanAt(original, 860, 745)).map(Math.round));
});

test('only the cover changes: the table pages are the same with or without a photo', async () => {
  const rows = [{ course: 'PMP', date: '2027-01-08', time: '19:00', mode: 'online' as const, city: '' }];
  const own = await renderSchedule({ rows, formats: ['feed'], coverPhoto: url }), plain = await renderSchedule({ rows, formats: ['feed'] });
  assert.ok(!own.feed[0].equals(plain.feed[0]));
  assert.ok(own.feed[1].equals(plain.feed[1]));
});

test('a described change edits the photo in use and is saved at the cover shape', async () => {
  const calls: EditRequest[] = [];
  const schedule = await editCoverPhoto('schedule', url, 'خلّي الخلفية أحمر', fake(calls));
  const meta = await sharp(readCoverPhoto(schedule.imageUrl)).metadata();
  assert.deepEqual([meta.width, meta.height], [1080, 1350]);
  assert.match(calls[0].prompt, /خلّي الخلفية أحمر/);
  assert.ok((await meanAt(calls[0].images[0].data, 100, 100))[1] > 130, 'the photo in use is what gets edited');
  const quiz = await editCoverPhoto('quiz', null, 'شيل الزرع', fake(calls));
  assert.deepEqual([quiz.width, quiz.height], [1080, 1920]);
  assert.match(calls[1].prompt, /remove the play button/);
  assert.doesNotMatch(coverPhotoPrompt('quiz', 'x', true), /remove the play button/);
  assert.match(coverPhotoPrompt('quiz', 'x', true), /never change their face/);
});

test('the quiz sends the picked photo to the model; without one it asks for a fresh picture as before', async () => {
  const quiz = builtinTemplates().find((t) => t.sourceImage === QUIZ_COVER)!;
  const calls: EditRequest[] = [];
  await renderReferenceDesign(quiz, { title: 'صح ولا غلط' }, 'story', '', fake(calls), undefined, { photo: url });
  assert.equal(calls[0].images.length, 2);
  assert.match(calls[0].prompt, /SECOND attached image/);
  assert.doesNotMatch(calls[0].prompt, /CREATE FRESH ARTWORK/);
  await renderReferenceDesign(quiz, { title: 'صح ولا غلط' }, 'story', '', fake(calls));
  assert.equal(calls[1].images.length, 1);
  assert.match(referencePrompt(quiz, { title: 'x' }, 'story', ''), /CREATE FRESH ARTWORK: invent a new/);
  assert.equal(hasCoverPhoto(builtinTemplates()[0].sourceImage), false);
});

test('a missing or outside photo is refused before any paid call', async () => {
  const calls: EditRequest[] = [];
  assert.throws(() => readCoverPhoto('/api/uploads/../../secret.png'), /صورة الغلاف/);
  await assert.rejects(editCoverPhoto('schedule', '/api/uploads/00000000-0000-4000-8000-000000000000.png', 'غيّر', fake(calls)), /صورة الغلاف/);
  assert.equal(calls.length, 0);
});
