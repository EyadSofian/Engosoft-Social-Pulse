import type { VideoFacts } from '../../domain/reels';
import { inspectVideoContainer } from '../../domain/video-container';

const once = (video: HTMLVideoElement, event: string) => new Promise<void>((resolve, reject) => {
  const done = () => { video.removeEventListener(event, done); video.removeEventListener('error', fail); resolve(); };
  const fail = () => { video.removeEventListener(event, done); video.removeEventListener('error', fail); reject(new Error('The browser could not read this video. Export it as a standard MP4 (H.264), or upload a cover image.')); };
  video.addEventListener(event, done);
  video.addEventListener('error', fail);
});

/**
 * Duration and size read from the file's own headers, the way the server reads them after upload. An iPhone MOV
 * in HEVC that this browser cannot play (Chrome on Windows) is still measured and uploaded; only its preview and
 * frame covers are missing, and a cover image can be uploaded instead.
 */
export async function readVideo(file: File): Promise<{ facts: VideoFacts; url: string }> {
  const read = async (at: number, length: number) => new Uint8Array(await file.slice(at, at + length).arrayBuffer());
  let facts: VideoFacts;
  try {
    const { width, height, duration } = await inspectVideoContainer(read, file.size);
    facts = { duration, width, height, bytes: file.size };
  } catch { throw new Error('This video could not be read. Use an MP4 or an iPhone MOV.'); }
  return { url: URL.createObjectURL(file), facts };
}

/** Evenly spaced stills from the video, at most 1080 px wide, to pick the cover from. */
export interface VideoFrame { url: string; timestampMs: number }
export async function timedVideoFrames(url: string, count = 6): Promise<VideoFrame[]> {
  const video = Object.assign(document.createElement('video'), { preload: 'auto', muted: true, playsInline: true, src: url });
  await once(video, 'loadeddata');
  const scale = Math.min(1, 1080 / video.videoWidth);
  const canvas = Object.assign(document.createElement('canvas'), { width: Math.round(video.videoWidth * scale), height: Math.round(video.videoHeight * scale) });
  const context = canvas.getContext('2d');
  if (!context) return [];
  const frames: VideoFrame[] = [];
  for (let i = 0; i < count; i++) {
    // Skip the very first and last moments, which are often black or a fade.
    video.currentTime = Math.min(video.duration - 0.1, (video.duration * (i + 0.5)) / count);
    await once(video, 'seeked');
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    frames.push({ url: canvas.toDataURL('image/jpeg', 0.9), timestampMs: Math.round(video.currentTime * 1000) });
  }
  return frames;
}

export const videoFrames = async (url: string, count = 6) => (await timedVideoFrames(url, count)).map((frame) => frame.url);

/** The largest cover a person may pick; it is shrunk in the browser before upload. */
export const COVER_MAX_BYTES = 50 * 1024 * 1024;

/**
 * A picked cover image as a JPEG data URL, at most 1920 px on its long side (a full 1080×1920 Reel).
 * Large camera or design exports stay sharp, and the result fits every platform's thumbnail limit.
 */
export async function coverImage(file: File, longSide = 1920): Promise<string> {
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  try {
    const scale = Math.min(1, longSide / Math.max(bitmap.width, bitmap.height));
    const canvas = Object.assign(document.createElement('canvas'), { width: Math.round(bitmap.width * scale), height: Math.round(bitmap.height * scale) });
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas unavailable.');
    // Transparent PNG areas become white, not black, once saved as JPEG.
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.92);
  } finally { bitmap.close(); }
}
