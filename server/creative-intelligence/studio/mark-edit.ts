/**
 * Mark-and-edit on a finished design: the person paints (or boxes) part of the picture on the Create page and
 * says what to change there. Only the painted pixels change; everything else, the official logo included, keeps
 * its exact pixels.
 *
 * The painted shape is the mask — not its bounding box — so fixing a hand does not repaint the sleeve next to it.
 * The area is edited inside a crop around it at the image model's full resolution, so a small area (a hand, a
 * face) comes back with more detail than the whole post could give it, and is pasted back with a soft edge.
 */
import sharp from 'sharp';
import type { CreativeImageProvider, ImageQuality } from '../generation/provider.js';
import type { Box } from '../generation/patch.js';
import { compileRegionEdit, verifyRegionEdit } from './edit-ai.js';
import { regionEditPrompt } from './studio.js';

/** Model sizes an area is edited at: the closest aspect ratio wins. */
const EDIT_SIZES = [{ w: 1024, h: 1024 }, { w: 1088, h: 1360 }, { w: 1360, h: 1088 }, { w: 1088, h: 1936 }, { w: 1936, h: 1088 }, { w: 1536, h: 864 }, { w: 864, h: 1536 }];
const nearestSize = (box: Box) => EDIT_SIZES.reduce((best, s) => (Math.abs(Math.log(s.w / s.h / (box.width / box.height))) < Math.abs(Math.log(best.w / best.h / (box.width / box.height))) ? s : best));

/**
 * A one-channel mask (0 or 255 per pixel) of `width`×`height`. sharp turns a one-channel raw image into three
 * channels on blur or resize, so every such step ends in `extractChannel(0)`.
 */
export interface Mask { data: Buffer; width: number; height: number }

/**
 * The person's drawing as a mask at the design's size: any painted pixel (alpha, or brightness when the drawing
 * has no alpha) counts. The drawing may come at any size; it is stretched to the design.
 */
export async function maskFromDrawing(drawing: Buffer, width: number, height: number): Promise<Mask> {
  const image = sharp(drawing, { limitInputPixels: 40_000_000 });
  const { hasAlpha } = await image.metadata();
  const channel = hasAlpha
    ? await sharp(drawing).resize(width, height, { fit: 'fill' }).ensureAlpha().extractChannel(3).raw().toBuffer()
    : await sharp(drawing).resize(width, height, { fit: 'fill' }).toColourspace('b-w').extractChannel(0).raw().toBuffer();
  const data = Buffer.alloc(width * height);
  for (let i = 0; i < data.length; i++) data[i] = channel[i] > 32 ? 255 : 0;
  return { data, width, height };
}

/** The smallest box around the painted pixels, or null when nothing is painted. */
export function boundsOf(mask: Mask): Box | null {
  let left = mask.width, top = mask.height, right = -1, bottom = -1;
  for (let y = 0; y < mask.height; y++) {
    const row = y * mask.width;
    for (let x = 0; x < mask.width; x++) {
      if (!mask.data[row + x]) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  }
  return right < 0 ? null : { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
}

/** The mask with these boxes cleared: protected areas (the official logo) never change. */
export function withoutBoxes(mask: Mask, boxes: Box[]): Mask {
  const data = Buffer.from(mask.data);
  for (const b of boxes) {
    const x0 = Math.max(0, Math.floor(b.x)), y0 = Math.max(0, Math.floor(b.y));
    const x1 = Math.min(mask.width, Math.ceil(b.x + b.width)), y1 = Math.min(mask.height, Math.ceil(b.y + b.height));
    for (let y = y0; y < y1; y++) data.fill(0, y * mask.width + x0, y * mask.width + Math.max(x0, x1));
  }
  return { ...mask, data };
}

/** Grows the mask by about `by` pixels (blur, then any touched pixel counts). */
async function dilate(mask: Mask, by: number): Promise<Mask> {
  if (by < 1) return mask;
  const blurred = await sharp(mask.data, { raw: { width: mask.width, height: mask.height, channels: 1 } }).blur(by / 2 + 0.3).extractChannel(0).raw().toBuffer();
  const data = Buffer.alloc(blurred.length);
  for (let i = 0; i < data.length; i++) data[i] = blurred[i] > 8 ? 255 : 0;
  return { ...mask, data };
}

/** A soft-edged alpha (0..255) from a hard mask, for pasting. */
async function feathered(mask: Mask, by: number): Promise<Buffer> {
  return by < 0.5 ? mask.data : sharp(mask.data, { raw: { width: mask.width, height: mask.height, channels: 1 } }).blur(by).extractChannel(0).raw().toBuffer();
}

/** `top` over `base` through a one-channel alpha (all three the same size): the base everywhere the alpha is 0. */
export async function blendThrough(base: Buffer, top: Buffer, alpha: Buffer, width: number, height: number): Promise<Buffer> {
  const under = await sharp(base).resize(width, height, { fit: 'fill' }).removeAlpha().raw().toBuffer();
  const over = await sharp(top).resize(width, height, { fit: 'fill' }).removeAlpha().raw().toBuffer();
  const out = Buffer.alloc(width * height * 3);
  for (let p = 0; p < width * height; p++) {
    const a = alpha[p] / 255;
    for (let c = 0; c < 3; c++) out[p * 3 + c] = Math.round(over[p * 3 + c] * a + under[p * 3 + c] * (1 - a));
  }
  return sharp(out, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

/** True when the model left most of the painted area flat (one colour): an unpainted hole. */
async function paintedFlat(image: Buffer, mask: Mask): Promise<boolean> {
  const rgb = await sharp(image).removeAlpha().raw().toBuffer();
  let n = 0, sum = 0, sq = 0;
  for (let p = 0; p < mask.width * mask.height; p += 3) {
    if (!mask.data[p]) continue;
    const l = (rgb[p * 3] + rgb[p * 3 + 1] + rgb[p * 3 + 2]) / 3;
    n++; sum += l; sq += l * l;
  }
  if (n < 50) return false;
  const mean = sum / n;
  return Math.sqrt(Math.max(0, sq / n - mean * mean)) < 3;
}

export interface MarkEditInput {
  /** The finished design, as the person sees it. */
  image: Buffer;
  /** What the person painted or boxed (any size; painted pixels mark the area). */
  drawing: Buffer;
  /** What to change there, in the person's words. */
  instruction: string;
  /** Areas that must never change, in design pixels (the official logo). */
  protect?: Box[];
  provider: CreativeImageProvider;
  quality: ImageQuality;
  env: NodeJS.ProcessEnv;
  /** Skip the planning and checking calls (tests). */
  plain?: boolean;
}
export interface MarkEditResult {
  image: Buffer;
  /** Where it changed: soft alpha at the design's size (0 = untouched), and the box around it. */
  alpha: Buffer;
  box: Box;
  notes: string[];
}

/**
 * One marked edit: the request is rewritten into a precise instruction with the area in view, the crop around the
 * area is edited with the painted shape as the mask, and only the painted pixels (grown a little, soft edge) are
 * pasted back. An unpainted hole is retried once; the result is checked against the request.
 */
export async function editMarked(input: MarkEditInput): Promise<MarkEditResult> {
  const { width = 0, height = 0 } = await sharp(input.image).metadata();
  if (!width || !height) throw new Error('تعذّر قراءة الصورة.');
  const painted = withoutBoxes(await maskFromDrawing(input.drawing, width, height), input.protect ?? []);
  const box = boundsOf(painted);
  if (!box) throw new Error((input.protect?.length ? 'المنطقة اللي حددتها كلها على الشعار، والشعار ما بيتعدّلش. حدّد جزء تاني.' : 'حدّد الجزء اللي عايز تعدّله الأول.'));
  if (box.width < 8 || box.height < 8) throw new Error('المنطقة صغيرة جدًا؛ ارسم على مساحة أكبر شوية.');
  // The model may repaint a little past the stroke so the edit blends; the soft edge hides the join.
  const grow = Math.round(Math.min(24, Math.max(3, Math.min(box.width, box.height) * 0.06)));
  const hole = withoutBoxes(await dilate(painted, grow), input.protect ?? []);
  const area = boundsOf(hole) ?? box;
  const notes: string[] = [];

  const brief = input.plain ? null : await compileRegionEdit(input.image, area, input.instruction, input.env).catch(() => null);
  if (brief?.note) notes.push(brief.note);
  const prompt = regionEditPrompt(brief?.prompt || input.instruction, input.instruction);

  // Context around the area, so the model sees light, perspective and what the area belongs to.
  const pad = Math.round(Math.max(64, Math.max(area.width, area.height) * 0.45));
  let context = { x: Math.max(0, area.x - pad), y: Math.max(0, area.y - pad), width: 0, height: 0 };
  context.width = Math.min(width, area.x + area.width + pad) - context.x;
  context.height = Math.min(height, area.y + area.height + pad) - context.y;
  if ((context.width * context.height) / (width * height) > 0.7) context = { x: 0, y: 0, width, height };
  const size = nearestSize(context);
  const crop = await sharp(input.image).extract({ left: context.x, top: context.y, width: context.width, height: context.height }).resize(size.w, size.h, { fit: 'fill', kernel: 'lanczos3' }).removeAlpha().png().toBuffer();
  const holeCrop = await sharp(hole.data, { raw: { width, height, channels: 1 } }).extract({ left: context.x, top: context.y, width: context.width, height: context.height }).resize(size.w, size.h, { fit: 'fill' }).extractChannel(0).raw().toBuffer();
  // The image API reads fully transparent mask pixels as the area to paint.
  const rgba = Buffer.alloc(size.w * size.h * 4);
  for (let p = 0; p < size.w * size.h; p++) { rgba[p * 4] = rgba[p * 4 + 1] = rgba[p * 4 + 2] = 0; rgba[p * 4 + 3] = holeCrop[p] > 127 ? 0 : 255; }
  const modelMask = await sharp(rgba, { raw: { width: size.w, height: size.h, channels: 4 } }).png().toBuffer();

  // The soft edge is cleared again inside protected areas: a blur would otherwise reach into the logo.
  const alpha = withoutBoxes({ data: await feathered(hole, Math.min(10, Math.max(1.5, grow / 2))), width, height }, input.protect ?? []).data;
  const draw = async (text: string) => {
    const [out] = await input.provider.edit({ prompt: text, size: `${size.w}x${size.h}`, quality: input.quality, images: [{ data: crop, mime: 'image/png' }], mask: modelMask, n: 1 });
    const back = await sharp(out.png).resize(context.width, context.height, { fit: 'fill', kernel: 'lanczos3' }).removeAlpha().png().toBuffer();
    const full = await sharp(input.image).removeAlpha().composite([{ input: back, left: context.x, top: context.y }]).png().toBuffer();
    return blendThrough(input.image, full, alpha, width, height);
  };
  let image = await draw(prompt);
  if (await paintedFlat(image, painted)) image = await draw(`${prompt}\nPaint the whole masked area completely; it must not stay blank, black or flat.`);
  if (!input.plain) notes.push(...(await verifyRegionEdit(input.image, image, area, input.instruction, input.env).catch(() => [])));
  return { image, alpha, box: area, notes };
}

/**
 * Where the finished design sits on its logo-free original: the design is the original scaled to cover the output
 * and centre-cropped (`toOutput`), so an output pixel (x, y) is original pixel ((x + left) / scale, (y + top) / scale).
 */
export function coverMapping(raw: { width: number; height: number }, out: { width: number; height: number }): { scale: number; left: number; top: number } {
  const scale = Math.max(out.width / raw.width, out.height / raw.height);
  return { scale, left: (raw.width * scale - out.width) / 2, top: (raw.height * scale - out.height) / 2 };
}

/**
 * The same edit on the logo-free original, so sizes made later from it carry the change: the edited design and its
 * alpha are mapped back through the cover crop and blended in. The alpha never covers the logo, so the original
 * stays logo-free.
 */
export async function carryToOriginal(raw: Buffer, edited: Buffer, alpha: Buffer, out: { width: number; height: number }): Promise<Buffer> {
  const { width: rw = 0, height: rh = 0 } = await sharp(raw).metadata();
  const map = coverMapping({ width: rw, height: rh }, out);
  // The design's area on the original, in original pixels.
  const w = Math.max(1, Math.round(out.width / map.scale)), h = Math.max(1, Math.round(out.height / map.scale));
  const left = Math.max(0, Math.min(rw - w, Math.round(map.left / map.scale))), top = Math.max(0, Math.min(rh - h, Math.round(map.top / map.scale)));
  const patch = await sharp(edited).resize(w, h, { fit: 'fill', kernel: 'lanczos3' }).removeAlpha().raw().toBuffer();
  const a = await sharp(alpha, { raw: { width: out.width, height: out.height, channels: 1 } }).resize(w, h, { fit: 'fill' }).extractChannel(0).raw().toBuffer();
  const rgba = Buffer.alloc(w * h * 4);
  for (let p = 0; p < w * h; p++) { rgba[p * 4] = patch[p * 3]; rgba[p * 4 + 1] = patch[p * 3 + 1]; rgba[p * 4 + 2] = patch[p * 3 + 2]; rgba[p * 4 + 3] = a[p]; }
  const layer = await sharp(rgba, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
  return sharp(raw).removeAlpha().composite([{ input: layer, left, top }]).png().toBuffer();
}
