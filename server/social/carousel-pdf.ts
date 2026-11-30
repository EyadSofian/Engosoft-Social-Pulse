import { readFile } from 'node:fs/promises';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import { CAROUSEL_LIMITS } from '../../src/domain/calendar-post.js';
import { publishingPreset } from '../../src/domain/output-presets.js';
import type { PreparedMedia } from './media.js';

export async function carouselPdf(slides: PreparedMedia[], title: string): Promise<Buffer> {
  const [min, max] = CAROUSEL_LIMITS.linkedin!;
  if (slides.length < min || slides.length > max || slides.some(slide => slide.type !== 'image')
    || new Set(slides.map(slide => slide.id)).size !== slides.length) {
    throw new Error(`اختار من ${min} إلى ${max} صورة مختلفة للكاروسيل.`);
  }

  const { width, height } = publishingPreset('linkedin-document')!;
  const pdf = await PDFDocument.create();
  pdf.setTitle(title);
  for (const slide of slides) {
    const source = await readFile(slide.file);
    const jpeg = slide.mimeType === 'image/jpeg' && slide.width === width && slide.height === height ? source :
      await sharp(source).rotate().flatten({ background: '#ffffff' })
        .resize(width, height, { fit: 'contain', background: '#ffffff' })
        .jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer();
    const artwork = await pdf.embedJpg(jpeg);
    pdf.addPage([width, height]).drawImage(artwork, { x: 0, y: 0, width, height });
  }
  const bytes = Buffer.from(await pdf.save());
  if (bytes.length > 100_000_000) throw new Error('ملف PDF أكبر من حد LinkedIn البالغ 100 MB.');
  return bytes;
}
