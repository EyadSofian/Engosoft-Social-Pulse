/**
 * Marked edits of a finished design, from the Create page itself: the person paints part of a design and says what
 * to change; that part is repainted (`editMarked`), the new design replaces the shown one, and the logo-free
 * original gets the same change so sizes made afterwards carry it. Every edit keeps the design it replaced, so it
 * can be undone.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import sharp from 'sharp';
import { carryToOriginal, editMarked } from '../studio/mark-edit.js';
import { followQualityFor, imageProviderFor, imageQualityFor, loadFullCreativeRun, updateTrace, type FullCreativeResult, type FullCreativeRun, type ProgressFn } from './full-creative.js';
import type { Box } from './patch.js';

/** How many earlier versions a design keeps for undo. */
export const EDIT_HISTORY_LIMIT = 20;

/** The official logo's box with a small margin: never repainted. */
export function logoGuard(result: Pick<FullCreativeResult, 'logo'>, size: { width: number; height: number }): Box[] {
  if (result.logo.requiresCreativeRepair) return [];
  const { x, y, width, height } = result.logo.placement;
  const margin = Math.round(Math.max(4, Math.min(size.width, size.height) * 0.008));
  return [{ x: x - margin, y: y - margin, width: width + 2 * margin, height: height + 2 * margin }];
}

export async function editRunResult(input: { requestId: string; directionId: string; instruction: string; drawing: Buffer; env?: NodeJS.ProcessEnv; onProgress?: ProgressFn; plain?: boolean }): Promise<FullCreativeRun> {
  const env = input.env ?? process.env;
  const run = loadFullCreativeRun(input.requestId);
  const result = run.results.find((r) => r.directionId === input.directionId);
  if (!result?.imagePath || !existsSync(result.imagePath)) throw new Error('الصورة دي مش موجودة على السيرفر.');
  input.onProgress?.({ stage: 'refining', directionId: input.directionId });
  const image = readFileSync(result.imagePath);
  const { width = 0, height = 0 } = await sharp(image).metadata();
  const quality = run.request.quality ?? (run.request.followDesign ? followQualityFor(env) : imageQualityFor(env));
  const edited = await editMarked({
    image, drawing: input.drawing, instruction: input.instruction, protect: logoGuard(result, { width, height }),
    provider: imageProviderFor(env, result.model), quality, env, plain: input.plain,
  });
  const tag = `e${randomBytes(4).toString('hex')}`;
  const imagePath = resolve(run.outputDir, `${input.directionId}-${tag}.png`);
  writeFileSync(imagePath, edited.image);
  let rawImagePath = result.rawImagePath;
  if (rawImagePath && existsSync(rawImagePath)) {
    // A failure here only costs the later sizes the change; the shown design is already edited.
    const original = await carryToOriginal(readFileSync(rawImagePath), edited.image, edited.alpha, { width, height }).catch(() => null);
    if (original) { rawImagePath = resolve(run.outputDir, `${input.directionId}-${tag}-raw.png`); writeFileSync(rawImagePath, original); }
  }
  // Read fresh: another size may have been added to the run while this was drawn.
  return updateTrace(input.requestId, (saved) => {
    const target = saved.results.find((r) => r.directionId === input.directionId);
    if (!target) return;
    target.editHistory = [...(target.editHistory ?? []), { imagePath: target.imagePath!, rawImagePath: target.rawImagePath, instruction: input.instruction.slice(0, 300), at: new Date().toISOString() }].slice(-EDIT_HISTORY_LIMIT);
    target.imagePath = imagePath;
    target.rawImagePath = rawImagePath;
    target.editNotes = edited.notes;
    target.imageCalls = (target.imageCalls ?? 0) + 1;
  });
}

/** Back to the design before the last marked edit. */
export function undoRunEdit(requestId: string, directionId: string): FullCreativeRun {
  return updateTrace(requestId, (saved) => {
    const target = saved.results.find((r) => r.directionId === directionId);
    const last = target?.editHistory?.pop();
    if (!target || !last) throw new Error('مفيش تعديل ترجع منه.');
    target.imagePath = last.imagePath;
    target.rawImagePath = last.rawImagePath;
    target.editNotes = [];
  });
}
