/**
 * Mark-and-edit on the Create page: only the painted pixels change, the logo never does, the logo-free original
 * gets the same change for later sizes, and every edit can be undone. A fake image model paints solid red.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import sharp from 'sharp';

process.env.MEDIA_DIR = mkdtempSync(join(tmpdir(), 'mark-edit-'));
const { boundsOf, carryToOriginal, coverMapping, editMarked, maskFromDrawing, withoutBoxes } = await import('../server/creative-intelligence/studio/mark-edit.js');
const { editRunResult, undoRunEdit, logoGuard } = await import('../server/creative-intelligence/generation/result-edit.js');
const { loadFullCreativeRun, writeTrace } = await import('../server/creative-intelligence/generation/full-creative.js');
const { toPublicRun } = await import('../server/creative-intelligence/generation/jobs.js');

const W = 200, H = 250;
const grey = () => sharp({ create: { width: W, height: H, channels: 3, background: { r: 120, g: 130, b: 140 } } }).png().toBuffer();
/** A drawing with one opaque painted rectangle on a transparent canvas, at `scale` × the design. */
const drawing = (box: { x: number; y: number; width: number; height: number }, scale = 1) => sharp({ create: { width: W * scale, height: H * scale, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
  .composite([{ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W * scale}" height="${H * scale}"><rect x="${box.x * scale}" y="${box.y * scale}" width="${box.width * scale}" height="${box.height * scale}" fill="#ff2d55"/></svg>`) }]).png().toBuffer();
const red = { name: 'fake', model: 'fake', calls: 0, async generate() { return []; },
  async edit(request: { size: string; mask?: Buffer }) {
    this.calls++;
    const [w, h] = request.size.split('x').map(Number);
    assert.ok(request.mask, 'the painted shape is sent as the mask');
    return [{ png: await sharp({ create: { width: w, height: h, channels: 3, background: { r: 255, g: 0, b: 0 } } }).png().toBuffer(), model: 'fake', size: request.size, quality: 'high' as const, latencyMs: 0 }];
  } };
const pixel = async (png: Buffer, x: number, y: number) => { const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true }); const i = (y * info.width + x) * 3; return [data[i], data[i + 1], data[i + 2]]; };

test('a drawing at any size becomes a mask at the design size; protected boxes are cleared', async () => {
  const mask = await maskFromDrawing(await drawing({ x: 40, y: 50, width: 60, height: 40 }, 2), W, H);
  assert.deepEqual(boundsOf(mask), { x: 40, y: 50, width: 60, height: 40 });
  assert.equal(boundsOf(withoutBoxes(mask, [{ x: 0, y: 0, width: W, height: H }])), null);
});

test('only the painted area changes; the logo box keeps its pixels even when painted over', async () => {
  const image = await grey();
  const logo = { x: 10, y: 10, width: 50, height: 30 };
  const out = await editMarked({ image, drawing: await drawing({ x: 20, y: 20, width: 100, height: 100 }), instruction: 'صلّح الإيد', protect: [logo], provider: red as never, quality: 'high', env: {}, plain: true });
  assert.deepEqual(await pixel(out.image, 90, 90), [255, 0, 0], 'inside the painted area: repainted');
  assert.deepEqual(await pixel(out.image, 180, 230), [120, 130, 140], 'far outside: untouched');
  assert.deepEqual(await pixel(out.image, 30, 25), [120, 130, 140], 'inside the logo box: untouched');
  // Every logo pixel, including the edge next to the painted area that the soft edge would blur into.
  const { data } = await sharp(out.image).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  let touched = 0;
  for (let y = logo.y; y < logo.y + logo.height; y++) for (let x = logo.x; x < logo.x + logo.width; x++) if (data[(y * W + x) * 3] !== 120) touched++;
  assert.equal(touched, 0, 'no logo pixel changed');
  const { width, height } = await sharp(out.image).metadata();
  assert.deepEqual([width, height], [W, H], 'the design keeps its full size');
});

test('a mark that is only on the logo, or nothing at all, is refused before any image call', async () => {
  const image = await grey();
  red.calls = 0;
  await assert.rejects(editMarked({ image, drawing: await drawing({ x: 12, y: 12, width: 20, height: 20 }), instruction: 'غيّره', protect: [{ x: 10, y: 10, width: 50, height: 30 }], provider: red as never, quality: 'high', env: {}, plain: true }), /الشعار/);
  await assert.rejects(editMarked({ image, drawing: await sharp({ create: { width: W, height: H, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer(), instruction: 'غيّره', provider: red as never, quality: 'high', env: {}, plain: true }), /حدّد/);
  assert.equal(red.calls, 0);
});

test('the change is carried to the logo-free original through the cover crop', async () => {
  assert.deepEqual(coverMapping({ width: 400, height: 500 }, { width: 200, height: 250 }), { scale: 0.5, left: 0, top: 0 });
  assert.deepEqual(coverMapping({ width: 400, height: 400 }, { width: 200, height: 250 }), { scale: 0.625, left: 25, top: 0 });
  const raw = await sharp({ create: { width: 400, height: 500, channels: 3, background: { r: 120, g: 130, b: 140 } } }).png().toBuffer();
  const edited = await sharp({ create: { width: W, height: H, channels: 3, background: { r: 255, g: 0, b: 0 } } }).png().toBuffer();
  const alpha = Buffer.alloc(W * H);
  for (let y = 100; y < 150; y++) alpha.fill(255, y * W + 100, y * W + 150);
  const out = await carryToOriginal(raw, edited, alpha, { width: W, height: H });
  assert.deepEqual(await pixel(out, 250, 250), [255, 0, 0], 'the same place on the 2× original');
  assert.deepEqual(await pixel(out, 20, 20), [120, 130, 140]);
});

test('editing a run replaces the shown design, keeps the original for undo, and undo restores it', async () => {
  const requestId = '11111111-2222-3333-4444-555555555555';
  const dir = resolve(process.env.MEDIA_DIR!, 'creatives', requestId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, 'd1.png'), await grey());
  writeFileSync(resolve(dir, 'd1-raw.png'), await grey());
  const logo = { variantId: 'lockup-blue', placement: { x: 10, y: 10, width: 50, height: 30, anchor: 'top-left' }, reason: '', confidence: 1, backgroundAssessment: { backgroundClass: 'light', luminance: 1, contrast: 5, visualComplexity: 0 }, policy: 'guideline', requiresCreativeRepair: false, resolverVersion: 'x' };
  writeTrace({ requestId, createdAt: '', request: { prompt: 'x', ownerId: 'u1' }, context: { status: 'skipped' }, brief: { canonicalCopy: { headline: 'x' }, directions: [] } as never, results: [{ directionId: 'd1', directionName: 'd1', status: 'ready', problems: [], imagePath: resolve(dir, 'd1.png'), rawImagePath: resolve(dir, 'd1-raw.png'), logo: logo as never, repaired: false, copyChecks: [], inspection: {} as never, prompt: '', model: 'fake', latencyMs: 0 }], versions: {} as never, outputDir: dir });
  const mod = await import('../server/creative-intelligence/generation/full-creative.js');
  mod.setImageProviderForTests(() => red as never);
  try {
    const run = await editRunResult({ requestId, directionId: 'd1', instruction: 'صلّح الإيد', drawing: await drawing({ x: 80, y: 80, width: 60, height: 60 }), env: {}, plain: true });
    const result = run.results[0];
    assert.match(result.imagePath!, /d1-e[0-9a-f]{8}\.png$/, 'served name: matches the creatives file route');
    assert.match(result.rawImagePath, /-raw\.png$/, 'the edited original stays private');
    assert.equal(result.editHistory?.length, 1);
    assert.deepEqual(await pixel(await sharp(result.imagePath!).toBuffer(), 110, 110), [255, 0, 0]);
    assert.deepEqual(logoGuard(result, { width: W, height: H }).length, 1);
    const shown = toPublicRun(run).results[0];
    assert.deepEqual(shown.edits?.map((e) => e.instruction), ['صلّح الإيد']);
    assert.ok(!JSON.stringify(shown).includes(dir), 'no server paths reach the browser');
    const back = undoRunEdit(requestId, 'd1');
    assert.equal(back.results[0].imagePath, resolve(dir, 'd1.png'));
    assert.equal(loadFullCreativeRun(requestId).results[0].editHistory?.length, 0);
    assert.throws(() => undoRunEdit(requestId, 'd1'), /مفيش/);
  } finally { mod.setImageProviderForTests(null); }
});
