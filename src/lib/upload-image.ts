/** Wider than any platform shows a post, so nothing visible is lost; a 4501 px export took minutes on a slow line. */
export const UPLOAD_MAX_WIDTH = 2160;
/** Smaller files travel as they are (data URL characters, about 1.1 MB of image). */
const SMALL = 1_500_000;

export interface UploadImage { name: string; dataUrl: string; width: number; height: number }

/** The image as it is sent: untouched when small and narrow enough, otherwise a high-quality JPEG with the same proportions. */
export async function uploadReady(image: UploadImage, max = UPLOAD_MAX_WIDTH): Promise<string> {
  if (image.width <= max && image.dataUrl.length <= SMALL) return image.dataUrl;
  const width = Math.min(image.width, max);
  const bitmap = await createImageBitmap(await (await fetch(image.dataUrl)).blob(), { imageOrientation: 'from-image' });
  try {
    const canvas = Object.assign(document.createElement('canvas'), { width, height: Math.round((image.height * width) / image.width) });
    const context = canvas.getContext('2d');
    if (!context) return image.dataUrl;
    context.fillStyle = '#ffffff'; context.fillRect(0, 0, canvas.width, canvas.height);
    context.imageSmoothingQuality = 'high'; context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const jpeg = canvas.toDataURL('image/jpeg', 0.95);
    return image.width <= max && jpeg.length >= image.dataUrl.length ? image.dataUrl : jpeg;
  } finally { bitmap.close(); }
}
