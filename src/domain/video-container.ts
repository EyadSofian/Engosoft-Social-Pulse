/**
 * Reads duration and picture size from the headers of an MP4 or a QuickTime MOV (what an iPhone records) without
 * decoding the video. Both are the same box format; the browser and the server share this reader, so a video the
 * browser cannot play (HEVC on Windows) is still measured the same way the server measures it.
 */
export type VideoContainer = 'mp4' | 'mov';
export interface ContainerFacts { container: VideoContainer; width: number; height: number; duration: number }
/** Reads exactly `length` bytes at `at`, or fewer at the end of the file. */
export type ReadAt = (at: number, length: number) => Promise<Uint8Array>;

export const VIDEO_MIME: Record<VideoContainer, string> = { mp4: 'video/mp4', mov: 'video/quicktime' };
/** Boxes a classic QuickTime file may start with when it has no `ftyp`. */
const QUICKTIME_FIRST = new Set(['wide', 'free', 'skip', 'moov', 'mdat', 'pnot']);

const text = (bytes: Uint8Array, from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));

export async function inspectVideoContainer(read: ReadAt, size: number): Promise<ContainerFacts> {
  const exact = async (at: number, n: number) => { const b = await read(at, n); if (b.length !== n) throw new Error('Truncated video.'); return new DataView(b.buffer, b.byteOffset, b.byteLength); };
  if (size < 16) throw new Error('Only MP4 or MOV videos are supported.');
  const head = await read(0, 12);
  if (head.length < 12) throw new Error('Truncated video.');
  const first = text(head, 4, 8);
  let container: VideoContainer;
  if (first === 'ftyp') container = text(head, 8, 12) === 'qt  ' ? 'mov' : 'mp4';
  else if (QUICKTIME_FIRST.has(first)) container = 'mov';
  else throw new Error('Only MP4 or MOV videos are supported.');

  let width = 0, height = 0, duration = 0, count = 0;
  async function boxes(start: number, end: number, depth = 0): Promise<void> {
    if (depth > 6) throw new Error('Invalid video nesting.');
    for (let at = start; at + 8 <= end;) {
      if (++count > 20_000) throw new Error('Too many video boxes.');
      const h = await exact(at, 8); let length = h.getUint32(0), header = 8;
      const type = text(new Uint8Array(h.buffer, h.byteOffset + 4, 4), 0, 4);
      if (length === 1) { if (at + 16 > end) throw new Error('Invalid video box.'); length = Number((await exact(at + 8, 8)).getBigUint64(0)); header = 16; }
      if (length === 0) length = end - at;
      if (!Number.isSafeInteger(length) || length < header || at + length > end) throw new Error('Invalid video box length.');
      if (type === 'moov' || type === 'trak' || type === 'mdia') await boxes(at + header, at + length, depth + 1);
      if (type === 'mvhd') {
        const version = (await exact(at + header, 1)).getUint8(0), n = version === 1 ? 32 : 20;
        if (length - header < n) throw new Error('Invalid duration.');
        const b = await exact(at + header, n), scale = b.getUint32(version === 1 ? 20 : 12), ticks = version === 1 ? Number(b.getBigUint64(24)) : b.getUint32(16);
        if (scale) duration = ticks / scale;
      }
      if (type === 'tkhd' && length >= 84) {
        // The last 44 bytes are the 3×3 display matrix then width and height (16.16 fixed point).
        const b = await exact(at + length - 44, 44);
        let w = b.getUint32(36) / 65536, ht = b.getUint32(40) / 65536;
        // A phone keeps a portrait video's frames landscape and rotates them by this matrix (a = 0, b = ±1).
        if (b.getInt32(0) === 0 && Math.abs(b.getInt32(4)) === 65536) [w, ht] = [ht, w];
        width = Math.max(width, w); height = Math.max(height, ht);
      }
      at += length;
    }
  }
  await boxes(0, size);
  if (!Number.isFinite(duration) || duration <= 0 || !width || !height) throw new Error('Video metadata missing.');
  return { container, width: Math.round(width), height: Math.round(height), duration };
}

/** A file the Reel uploader takes: MP4, or MOV from an iPhone (some systems give no type, so the name decides). */
export const isReelVideoFile = (file: { type: string; name: string }) =>
  ['video/mp4', 'video/quicktime'].includes(file.type) || (!file.type || file.type === 'application/octet-stream') && /\.(mp4|mov)$/i.test(file.name);
/** What file pickers offer for a Reel. */
export const REEL_ACCEPT = 'video/mp4,video/quicktime,.mp4,.mov';
