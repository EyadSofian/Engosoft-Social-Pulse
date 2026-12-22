import { CAROUSEL_LIMITS } from './calendar-post';
import type { Channel } from './shared';
import type { CreativeImages, PageSize } from './output-presets';

/**
 * Several finished images uploaded together become one carousel post. They are stored as the post's pages, the
 * same way a course schedule's pages are, so the publish window and the queue send them all, in this order.
 */
/** Facebook takes at most 10 images in a carousel, the lowest limit of the carousel platforms. */
export const MAX_UPLOAD_IMAGES = 10;
/** Instagram refuses wider images; carousel images are scaled down to this width before upload. */
export const CAROUSEL_MAX_WIDTH = 1440;

export interface PickedImage { width: number; height: number }

/** Shapes an Instagram post can use. Its API documents 4:5 to 1.91:1; 3:4 and 1200×627 are sent as they are, and copied into range only if it refuses. */
export const fitsInstagram = ({ width, height }: PickedImage) => width / height >= 0.745 && width / height <= 1.93;

/** Square when every image is square (Facebook's usual carousel size), otherwise the 4:5 feed size. */
export const uploadPageSize = (images: PickedImage[]): PageSize =>
  images.every((image) => Math.abs(image.width / image.height - 1) < 0.03) ? 'square' : 'feed';

/** The creative of an uploaded post: one image, or every image as carousel pages with the first as the cover. */
export function uploadedCreative(urls: string[], images: PickedImage[]): CreativeImages & { requestId: string; directionId: string; imageUrl: string; directionName: string } {
  const base = { requestId: 'upload', directionId: 'upload', imageUrl: urls[0] };
  if (urls.length < 2) return { ...base, directionName: 'Uploaded design' };
  return { ...base, directionName: 'Uploaded carousel', pages: { [uploadPageSize(images)]: urls } };
}

/** Why a chosen platform will not take these images as a carousel; empty when every platform will. */
export function carouselIssues(platforms: Channel[], images: PickedImage[]): { en: string; ar: string }[] {
  if (images.length < 2) return [];
  const issues: { en: string; ar: string }[] = [];
  const without = platforms.filter((platform) => !CAROUSEL_LIMITS[platform as keyof typeof CAROUSEL_LIMITS]);
  if (without.length) issues.push({ en: `${without.join(', ')} take no photo carousel from here; publish there by hand.`, ar: `${without.join('، ')} مبتاخدش كاروسيل صور من هنا؛ انشر عليها يدوي.` });
  if (platforms.includes('instagram') && images.some((image) => !fitsInstagram(image)))
    issues.push({ en: 'Instagram takes images from 3:4 (portrait) to 1.91:1 (landscape); a taller image will be refused there.', ar: 'إنستجرام بياخد صور من 3:4 (طولي) لحد 1.91:1 (عرضي)؛ الصورة الأطول من كده هتترفض هناك.' });
  return issues;
}
