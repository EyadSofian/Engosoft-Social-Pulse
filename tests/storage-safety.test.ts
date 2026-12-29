import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile, writeFile, mkdir, readdir, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable, PassThrough } from 'node:stream';
import express from 'express';

const root = mkdtempSync(join(tmpdir(), 'storage-safety-'));
process.env.DATA_FILE = join(root, 'test.sqlite'); process.env.MEDIA_DIR = root;
delete process.env.DATABASE_URL;
const media = await import('../server/social/media');
await import('../server/workspace'); await import('../server/social/store');
const auth = await import('../server/auth');
const { db, initDb } = await import('../server/db');
const { reserveStorage, storageInventory, storageLimits, GiB, MiB } = await import('../server/storage');
const { attachVideoStream, inspectMP4File } = await import('../server/social/video-upload');
const { retentionPolicy, retentionPreview, runStorageMaintenance, restoreMediaAsset } = await import('../server/storage-retention');
const { setSetting } = await import('../server/settings');
const { registerStorageRoutes } = await import('../server/storage-routes');
const { registerSocialRoutes } = await import('../server/social/routes');
await initDb();
const admin = await auth.createUser({ name: 'Admin', email: 'storage@example.test', password: 'test-password-123', role: 'admin', departmentId: 'marketing' });
const staff = await auth.createUser({ name: 'Creator', email: 'staff@example.test', password: 'test-password-123', role: 'creator', departmentId: 'hr' });
let acting = admin;
const app = express(); app.use(express.json()); app.use((req, _res, next) => { req.user = acting; next(); }); registerStorageRoutes(app); registerSocialRoutes(app);
const server = app.listen(0, '127.0.0.1'); await new Promise<void>(r => server.once('listening', r));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
after(async () => { await new Promise<void>(r => server.close(() => r())); await db.close(); rmSync(root, { recursive: true, force: true }); });
const DAY = 86_400_000, now = Date.now(), old = new Date(now - 60 * DAY).toISOString();
async function content(status = 'draft', channels = ['youtube']) {
  const id = randomUUID(); await db.run('INSERT INTO content_items(id,title,status,owner_id,channels_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?)', [id, 'Storage fixture', status, admin.id, JSON.stringify(channels), old, old]); return id;
}
async function asset(contentId: string, pinned = 0) {
  const id = randomUUID(), path = join(root, 'social', `${id}.mp4`); await mkdir(join(root, 'social'), { recursive: true }); await writeFile(path, 'source');
  await db.run('INSERT INTO social_media(id,content_id,path,metadata_json,created_at,pinned) VALUES(?,?,?,?,?,?)', [id, contentId, path, JSON.stringify({ type: 'video', bytes: 6, url: `/api/social/assets/${id}` }), old, pinned]); return { id, path, contentId };
}
async function job(contentId: string, provider = 'youtube', state = 'published') {
  await db.run('INSERT INTO social_publish_jobs(id,content_id,account_id,provider,actor_id,state,external_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)', [randomUUID(), contentId, `${provider}:${randomUUID()}`, provider, admin.id, state, state === 'published' ? 'verified-remote-id' : null, old, old]);
}
const box = (type: string, payload: Buffer) => { const h = Buffer.alloc(8); h.writeUInt32BE(payload.length + 8); h.write(type, 4); return Buffer.concat([h, payload]); };
function mp4() {
  const mvhd = Buffer.alloc(100); mvhd.writeUInt32BE(1000, 12); mvhd.writeUInt32BE(10_000, 16);
  const tkhd = Buffer.alloc(84); tkhd.writeUInt32BE(1080 * 65536, 76); tkhd.writeUInt32BE(1920 * 65536, 80);
  return Buffer.concat([box('ftyp', Buffer.from('isom0000')), box('mdat', Buffer.alloc(64)), box('moov', Buffer.concat([box('mvhd', mvhd), box('trak', box('tkhd', tkhd))]))]);
}

test('automatic deletion is disabled by default, including for old verified publications', async () => {
  assert.equal((await retentionPolicy()).enabled, false);
  const id = await content('published'), a = await asset(id); await job(id);
  assert.equal((await retentionPreview()).candidateCount, 1);
  await runStorageMaintenance(now); assert.equal((await readFile(a.path)).toString(), 'source');
  await db.run('UPDATE social_media SET pinned=1 WHERE id=?', [a.id]);
});
test('video streams are saved with inspected metadata and no incomplete file remains', async () => {
  const id = await content(), bytes = mp4();
  const saved = await attachVideoStream(id, Readable.from([bytes]), bytes.length);
  assert.equal(saved.width, 1080); assert.equal(saved.height, 1920); assert.equal(saved.duration, 10);
  assert.deepEqual(await readFile(join(root, 'social', `${saved.id}.mp4`)), bytes);
  assert.deepEqual(await readdir(join(root, 'social', '.incoming')), []);
  assert.equal((await media.contentMedia(id)).length, 1);
});
test('invalid, oversized and approved-content video uploads leave no partial file', async () => {
  const id = await content();
  await assert.rejects(attachVideoStream(id, Readable.from([Buffer.from('not mp4')]), 7));
  await assert.rejects(attachVideoStream(id, Readable.from([mp4()]), 2), (e: any) => e.status === 413);
  const approved = await content('approved'); await assert.rejects(attachVideoStream(approved, Readable.from([mp4()]), mp4().length), (e: any) => e.status === 409);
  assert.deepEqual(await readdir(join(root, 'social', '.incoming')), []);
  assert.equal((await media.contentMedia(id)).length, 0);
});
test('an interrupted upload cleans up and concurrent video uploads are rejected before buffering', async () => {
  const stream = new PassThrough(), started = new Promise<void>(r => stream.once('resume', r));
  const pending = assert.rejects(attachVideoStream(await content(), stream, 100));
  await started;
  await assert.rejects(attachVideoStream(await content(), Readable.from([mp4()]), mp4().length), (e: any) => e.status === 429);
  stream.destroy(new Error('client disconnected')); await pending;
  assert.deepEqual(await readdir(join(root, 'social', '.incoming')), []);
});
test('the default file limit uses the 50 GB volume and still leaves the disk reserve', () => {
  const { maxBytes, reserveBytes } = storageLimits();
  assert.equal(maxBytes, 40 * GiB); assert.ok(maxBytes + reserveBytes < 45 * GiB);
});
test('quota reservations arbitrate concurrent writes and preserve the free-disk reserve', async () => {
  const inventory = await storageInventory(true);
  process.env.MEDIA_MAX_GB = String((inventory.bytes + 2 * MiB) / GiB);
  const release = await reserveStorage(1.5 * MiB);
  try { await assert.rejects(reserveStorage(1.5 * MiB), (e: any) => e.status === 507); } finally { release(); delete process.env.MEDIA_MAX_GB; }
  process.env.MEDIA_RESERVE_GB = '1000000';
  try { await assert.rejects(reserveStorage(1), (e: any) => e.status === 507); } finally { delete process.env.MEDIA_RESERVE_GB; }
});
test('the real HTTP video route accepts streamed MP4, rejects unauthorized users, and returns a storage-full response', async () => {
  const id = await content(), upload = () => fetch(base + `/api/social/content/${id}/video`, { method: 'POST', headers: { 'Content-Type': 'video/mp4' }, body: new Uint8Array(mp4()) });
  const response = await upload(); assert.equal(response.status, 200); assert.equal((await response.json()).duration, 10);
  process.env.MEDIA_MAX_GB = '0.0000001';
  try { const blocked = await upload(); assert.equal(blocked.status, 507); assert.equal((await blocked.json()).code, 'storage_full'); } finally { delete process.env.MEDIA_MAX_GB; }
  acting = staff; assert.equal((await upload()).status, 403); acting = admin;
  assert.equal((await media.contentMedia(id)).length, 1);
});
test('publishing the same approved design to several accounts reuses one prepared image', async () => {
  const sharp = (await import('sharp')).default, workspace = await import('../server/workspace');
  const id = await content('approved'), name = `${randomUUID()}.png`, url = `/api/uploads/${name}`;
  await mkdir(join(root, 'uploads'), { recursive: true });
  await writeFile(join(root, 'uploads', name), await sharp({ create: { width: 600, height: 600, channels: 3, background: '#c00' } }).png().toBuffer());
  await db.run('UPDATE content_items SET creative_json=? WHERE id=?', [JSON.stringify({ requestId: 'fixture', directionId: 'd1', imageUrl: url }), id]);
  const item = (await workspace.getContent(id))!;
  const first = await media.resolveMedia(item, [url]), second = await media.resolveMedia(item, [url]);
  assert.equal(first[0].id, second[0].id); assert.equal((await media.contentMedia(id)).length, 1);
  await writeFile(join(root, 'uploads', name), await sharp({ create: { width: 600, height: 600, channels: 3, background: '#00c' } }).png().toBuffer());
  assert.notEqual((await media.resolveMedia(item, [url]))[0].id, first[0].id);
});
test('Instagram receives the original design; a fitting copy is used only after Instagram refuses its shape', async () => {
  const sharp = (await import('sharp')).default, workspace = await import('../server/workspace');
  const accounts = await import('../server/social/accounts'), providers = await import('../server/social/publish-providers');
  process.env.TOKEN_ENCRYPTION_KEY ||= Buffer.alloc(32, 7).toString('base64'); process.env.APP_URL ||= 'https://app.example.test';
  await (await import('../server/social/store')).saveSecret('fixture', { accessToken: 'fixture-token' });
  const account = await accounts.registerAccount('instagram', 'ig-shape', 'Shape', admin.id, 'fixture', ['instagram_basic', 'instagram_content_publish']);
  await mkdir(join(root, 'uploads'), { recursive: true });
  const realFetch = globalThis.fetch;
  const idOf = (url: string) => new URL(url).pathname.split('/').pop();
  try {
    for (const [width, height, w, h] of [[2160, 2700, 1440, 1800], [1080, 1440, 1152, 1440], [2160, 2880, 1440, 1800], [1200, 627, 1200, 629]]) {
      const id = await content('approved', ['instagram']), name = `${randomUUID()}.png`, url = `/api/uploads/${name}`;
      await writeFile(join(root, 'uploads', name), await sharp({ create: { width, height, channels: 3, background: '#164684' } }).png().toBuffer());
      await db.run('UPDATE content_items SET creative_json=? WHERE id=?', [JSON.stringify({ requestId: 'upload', directionId: 'upload', imageUrl: url }), id]);
      const item = (await workspace.getContent(id))!, [original] = await media.resolveMedia(item, [url]);
      assert.deepEqual([original.width, original.height], [width, height]);
      const input = { contentId: id, accountId: account.id, kind: 'image', mode: 'direct', media: [{ url }], consent: true } as any;
      assert.doesNotThrow(() => media.validateMedia('instagram', input, [original], 'Caption'), `${width}x${height}`);
      let sent: string[] = [], refusal: object | null = null;
      globalThis.fetch = async (target, init) => {
        if (String(target).includes('content_publishing_limit')) return Response.json({ data: [] });
        sent.push(idOf(JSON.parse(String(init!.body)).image_url)!);
        return refusal && sent.length === 1 ? Response.json({ error: refusal }, { status: 400 }) : Response.json({ id: 'container' });
      };
      const send = () => providers.submit(account, input, 'Caption', 'Title', [original], { id: 'job' } as any, async () => {});
      assert.equal((await send()).remoteId, 'container'); assert.deepEqual(sent, [original.id], 'the original goes out untouched');
      sent = []; refusal = { code: 36003, error_subcode: 2207009, message: 'The aspect ratio is not supported.' };
      assert.equal((await send()).remoteId, 'container'); assert.equal(sent.length, 2); assert.equal(sent[0], original.id);
      const copy = (await media.contentMedia(id, true)).find((m) => m.id === sent[1])!;
      assert.deepEqual([copy.width, copy.height, copy.sourceAssetId], [w, h, original.id]);
      sent = []; refusal = { code: 10, message: 'Permission denied' };
      await assert.rejects(send, /Permission denied/); assert.equal(sent.length, 1, 'other refusals are never retried');
      assert.equal((await workspace.getContent(id))!.updatedAt, item.updatedAt, 'approval stays valid');
      assert.equal((await media.contentMedia(id)).length, 1, 'the copy is hidden from the attachment list');
    }
  } finally { globalThis.fetch = realFetch; }
});
test('retention protects every non-published status and incomplete/failed/unknown publication', async () => {
  for (const status of ['draft', 'needs_review', 'approved', 'scheduled', 'archived', 'cancelled']) { const id = await content(status); await asset(id); await job(id); }
  for (const state of ['processing', 'awaiting_user', 'unknown', 'failed']) { const id = await content('published'); await asset(id); await job(id, 'youtube', state); }
  const partial = await content('published', ['youtube', 'instagram']); await asset(partial); await job(partial);
  const queued = await content('published'); await asset(queued); await job(queued);
  await db.run('INSERT INTO social_publish_queue(id,content_id,account_id,kind,publish_at,state,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)', [randomUUID(), queued, 'youtube:account', 'video', old, 'queued', admin.id, old, old]);
  const pinned = await content('published'); await asset(pinned, 1); await job(pinned);
  assert.equal((await retentionPreview()).candidateCount, 0);
});
test('confirmed retention quarantines first, allows pinned restoration, and only purges after grace', async () => {
  await setSetting('storage.retention', { enabled: true, publishedDays: 30, trashDays: 7 });
  const id = await content('published'), a = await asset(id); await job(id);
  const result = await runStorageMaintenance(now); assert.equal(result.quarantined, 1); assert.equal(result.purged, 0);
  assert.equal((await media.contentMedia(id)).length, 0);
  assert.equal((await media.expiredContentMedia(id))[0].state, 'quarantined');
  assert.equal((await db.get('SELECT storage_state FROM social_media WHERE id=?', [a.id]))?.storage_state, 'quarantined');
  await restoreMediaAsset(a.id); assert.equal((await readFile(a.path)).toString(), 'source');
  assert.equal((await db.get('SELECT pinned FROM social_media WHERE id=?', [a.id]))?.pinned, 1);
  const doomed = await content('published'), b = await asset(doomed); await job(doomed);
  await runStorageMaintenance(now); await runStorageMaintenance(now + 6 * DAY);
  assert.equal((await db.get('SELECT storage_state FROM social_media WHERE id=?', [b.id]))?.storage_state, 'quarantined');
  await runStorageMaintenance(now + 8 * DAY);
  assert.equal((await db.get('SELECT storage_state FROM social_media WHERE id=?', [b.id]))?.storage_state, 'purged');
  await assert.rejects(lstat(join(root, 'social', '.trash', `${b.id}.mp4`)));
});
test('returning a quarantined post to review restores its needed source instead of purging it', async () => {
  const id = await content('published'), a = await asset(id); await job(id);
  await runStorageMaintenance(now); await db.run("UPDATE content_items SET status='draft' WHERE id=?", [id]);
  await runStorageMaintenance(now + 8 * DAY);
  assert.equal((await readFile(a.path)).toString(), 'source');
  assert.equal((await db.get('SELECT storage_state,pinned FROM social_media WHERE id=?', [a.id]))?.storage_state, 'active');
});
test('storage policy is admin-only, needs explicit deletion consent, and rejects other origins', async () => {
  const post = (body: unknown, origin?: string) => fetch(base + '/api/storage/policy', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) }, body: JSON.stringify(body) });
  assert.equal((await post({ enabled: true, publishedDays: 30, trashDays: 7 })).status, 400);
  assert.equal((await post({ enabled: true, publishedDays: 30, trashDays: 7, confirmPermanentDeletion: true }, 'https://other.example')).status, 403);
  acting = staff; assert.equal((await fetch(base + '/api/storage')).status, 403);
  assert.equal((await post({ enabled: false, publishedDays: 30, trashDays: 7 })).status, 403); acting = admin;
  assert.equal((await post({ enabled: false, publishedDays: 30, trashDays: 7 })).status, 200);
  const report = await (await fetch(base + '/api/storage')).json();
  assert.equal(report.policy.enabled, false); assert.ok(report.inventory.freeBytes > 0); assert.ok(!JSON.stringify(report).includes(root));
});
test('a video uploaded in pieces is saved whole, and retried, out-of-order or oversized pieces are handled', async () => {
  acting = admin;
  const id = await content(), bytes = mp4(), path = base + `/api/social/content/${id}/video/uploads`;
  const json = { 'Content-Type': 'application/json' }, raw = { 'Content-Type': 'application/octet-stream' };
  const start = await fetch(path, { method: 'POST', headers: json, body: JSON.stringify({ bytes: bytes.length }) });
  assert.equal(start.status, 201); const { uploadId } = await start.json();
  // Only one video at a time, even across posts.
  assert.equal((await fetch(base + `/api/social/content/${await content()}/video/uploads`, { method: 'POST', headers: json, body: JSON.stringify({ bytes: 10 }) })).status, 429);
  const put = (offset: number, part: Buffer) => fetch(`${path}/${uploadId}?offset=${offset}`, { method: 'PUT', headers: raw, body: new Uint8Array(part) });
  const half = 60;
  assert.equal((await put(half, bytes.subarray(half))).status, 409, 'a piece past what was received is refused');
  assert.equal((await (await put(0, bytes.subarray(0, half))).json()).received, half);
  assert.equal((await (await put(0, bytes.subarray(0, half))).json()).received, half, 'a retried piece is accepted');
  assert.equal((await fetch(`${path}/${uploadId}/finish`, { method: 'POST' })).status, 409, 'cannot finish before every piece arrived');
  assert.equal((await put(half, Buffer.concat([bytes.subarray(half), Buffer.alloc(5)]))).status, 413, 'a piece past the declared size is refused');
  assert.equal((await (await put(half, bytes.subarray(half))).json()).received, bytes.length);
  const saved = await (await fetch(`${path}/${uploadId}/finish`, { method: 'POST' })).json();
  assert.equal(saved.width, 1080); assert.equal(saved.duration, 10);
  assert.deepEqual(await readFile(join(root, 'social', `${saved.id}.mp4`)), bytes);
  assert.deepEqual(await readdir(join(root, 'social', '.incoming')), []);
  assert.equal((await media.contentMedia(id)).length, 1);
  assert.equal((await fetch(`${path}/${uploadId}/finish`, { method: 'POST' })).status, 404, 'a finished upload is closed');
});
test('a piece-by-piece upload that is not an MP4 is refused and frees the slot', async () => {
  acting = admin;
  const id = await content(), path = base + `/api/social/content/${id}/video/uploads`, junk = Buffer.from('definitely not an mp4 file');
  const { uploadId } = await (await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ bytes: junk.length }) })).json();
  await fetch(`${path}/${uploadId}?offset=0`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: new Uint8Array(junk) });
  assert.equal((await fetch(`${path}/${uploadId}/finish`, { method: 'POST' })).status, 400);
  assert.deepEqual(await readdir(join(root, 'social', '.incoming')), []);
  const again = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ bytes: 10 }) });
  assert.equal(again.status, 201); await fetch(`${path}/${(await again.json()).uploadId}`, { method: 'DELETE' });
  assert.equal((await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ bytes: 1536 * 1024 * 1024 }) })).status, 413);
});
/** What an iPhone records: a QuickTime `ftyp`, landscape frames and a 90° display matrix for a portrait video. */
function iphoneMov() {
  const mvhd = Buffer.alloc(100); mvhd.writeUInt32BE(600, 12); mvhd.writeUInt32BE(600 * 12, 16);
  const tkhd = Buffer.alloc(84); tkhd.writeInt32BE(0, 40); tkhd.writeInt32BE(65536, 44); tkhd.writeInt32BE(-65536, 52); tkhd.writeInt32BE(0, 56); tkhd.writeInt32BE(0x40000000, 72);
  tkhd.writeUInt32BE(1920 * 65536, 76); tkhd.writeUInt32BE(1080 * 65536, 80);
  return Buffer.concat([box('ftyp', Buffer.from('qt  \0\0\0\0qt  ')), box('wide', Buffer.alloc(0)), box('mdat', Buffer.alloc(64)), box('moov', Buffer.concat([box('mvhd', mvhd), box('trak', box('tkhd', tkhd))]))]);
}
test('an iPhone MOV is kept as MOV, measured upright, and passes the publishing checks', async () => {
  const id = await content(), bytes = iphoneMov();
  assert.equal((await inspectMP4File(await (async () => { const p = join(root, 'probe.mov'); await writeFile(p, bytes); return p; })())).container, 'mov');
  const saved = await attachVideoStream(id, Readable.from([bytes]), bytes.length);
  assert.equal(saved.mimeType, 'video/quicktime');
  assert.deepEqual([saved.width, saved.height, saved.duration], [1080, 1920, 12], 'the rotation matrix turns 1920×1080 frames into a portrait video');
  assert.deepEqual(await readFile(join(root, 'social', `${saved.id}.mov`)), bytes, 'the file is kept byte for byte');
  assert.deepEqual(await readdir(join(root, 'social', '.incoming')), []);
  const prepared = { ...saved, file: join(root, 'social', `${saved.id}.mov`) };
  for (const provider of ['instagram', 'facebook', 'youtube'] as const)
    assert.doesNotThrow(() => media.validateMedia(provider, { contentId: id, accountId: 'a', kind: 'video', media: [saved], mode: 'direct', consent: true, privacy: 'public', categoryId: '22', madeForKids: false }, [prepared], 'Caption'));
  assert.doesNotThrow(() => media.validateMedia('instagram', { contentId: id, accountId: 'a', kind: 'story', media: [saved], mode: 'direct', consent: true }, [prepared], ''), 'an upright 9:16 iPhone video can be a Story');
});
test('a QuickTime file without ftyp is read; other containers are refused', async () => {
  const mvhd = Buffer.alloc(100); mvhd.writeUInt32BE(1000, 12); mvhd.writeUInt32BE(5000, 16);
  const tkhd = Buffer.alloc(84); tkhd.writeUInt32BE(1080 * 65536, 76); tkhd.writeUInt32BE(1920 * 65536, 80);
  const classic = Buffer.concat([box('moov', Buffer.concat([box('mvhd', mvhd), box('trak', box('tkhd', tkhd))])), box('mdat', Buffer.alloc(16))]);
  const id = await content(), saved = await attachVideoStream(id, Readable.from([classic]), classic.length);
  assert.equal(saved.mimeType, 'video/quicktime'); assert.equal(saved.duration, 5);
  const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(60)]);
  await assert.rejects(attachVideoStream(await content(), Readable.from([webm]), webm.length));
  assert.deepEqual(await readdir(join(root, 'social', '.incoming')), []);
});
test('retention moves a MOV to the recovery bin like an MP4', async () => {
  const id = await content('published'), bytes = iphoneMov(), file = join(root, 'social', `${randomUUID()}.mov`);
  const assetId = file.slice(-40, -4); await writeFile(file, bytes);
  await db.run('INSERT INTO social_media(id,content_id,path,metadata_json,created_at) VALUES(?,?,?,?,?)', [assetId, id, file, JSON.stringify({ type: 'video', mimeType: 'video/quicktime', bytes: bytes.length, url: `/api/social/assets/${assetId}` }), old]);
  await job(id);
  await setSetting('storage.retention', { enabled: true, publishedDays: 30, trashDays: 7 });
  try {
    await runStorageMaintenance(now);
    assert.equal((await db.get<{ storage_state: string }>('SELECT storage_state FROM social_media WHERE id=?', [assetId]))!.storage_state, 'quarantined');
    assert.deepEqual(await readFile(join(root, 'social', '.trash', `${assetId}.mov`)), bytes);
  } finally { await setSetting('storage.retention', { enabled: false, publishedDays: 30, trashDays: 7 }); }
});
