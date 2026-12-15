import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import sharp from 'sharp';
const directory = mkdtempSync(join(tmpdir(), 'publish-queue-'));
process.env.DATA_FILE = join(directory, 'test.sqlite');
process.env.MEDIA_DIR = directory;
process.env.TOKEN_ENCRYPTION_KEY = randomBytes(32).toString('base64');
process.env.APP_URL = 'http://127.0.0.1:4100';
const auth = await import('../server/auth');
const ws = await import('../server/workspace');
const store = await import('../server/social/store');
const accounts = await import('../server/social/accounts');
const queue = await import('../server/social/queue');
const { db, initDb } = await import('../server/db');
await initDb();

const originalFetch = globalThis.fetch;
after(async () => { globalThis.fetch = originalFetch; await db.close(); rmSync(directory, { recursive: true, force: true }); });

const admin = await auth.createUser({ name: 'Admin', email: 'queue-admin@example.test', password: 'test-password-123', role: 'admin', departmentId: 'marketing' });
const supervisor = await auth.createUser({ name: 'Supervisor', email: 'queue-supervisor@example.test', password: 'test-password-123', role: 'supervisor', departmentId: 'marketing' });
const creator = await auth.createUser({ name: 'Creator', email: 'queue-creator@example.test', password: 'test-password-123', role: 'creator', departmentId: 'operations' });
const page = await accounts.registerAccount('facebook', 'page-1', 'Engosoft', admin.id, 'fb-queue', ['pages_manage_posts']);
await store.saveSecret('fb-queue', { accessToken: 'page-token', expiresAt: Date.now() + 3600_000, scopes: ['pages_manage_posts'] });
const tiktok = await accounts.registerAccount('tiktok', 'tt-1', '@engosoft', admin.id, 'tt-queue', ['video.list']);

// The approved creative the platform receives.
mkdirSync(join(directory, 'creatives', 'req'), { recursive: true });
await sharp({ create: { width: 1080, height: 1350, channels: 3, background: '#0046ff' } }).png().toFile(join(directory, 'creatives', 'req', 'feed.png'));
const creative = { requestId: 'req', directionId: 'feed', imageUrl: '/api/creatives/req/feed.png' };

/** Records Graph writes; every read reports the post as published. */
function facebook() {
  const writes: string[] = [];
  globalThis.fetch = async (url, init) => {
    if (init?.method === 'POST') { writes.push(String(url)); return Response.json({ id: 'photo-1', post_id: 'page-1_post-1' }); }
    return Response.json({ id: 'page-1_post-1', is_published: true, permalink_url: 'https://facebook.com/page-1_post-1' });
  };
  return writes;
}

async function approved(title: string, channels: ('facebook' | 'tiktok' | 'whatsapp')[] = ['facebook']) {
  const item = await ws.createContent(creator, { title, channels, captions: { facebook: `${title} caption` }, creative });
  await ws.transition(creator, item.id, 'ready_for_review', {});
  await ws.transition(admin, item.id, 'approved', {});
  return item.id;
}
const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

test('targets show which accounts can publish the post from the simple flow', async () => {
  const id = await approved('Targets', ['facebook', 'tiktok']);
  const targets = await queue.publishTargets((await ws.getContent(id))!);
  assert.deepEqual(targets.find((t) => t.accountId === page.id), { accountId: page.id, provider: 'facebook', name: 'Engosoft', ready: true, reason: null, kind: 'image' });
  assert.equal(targets.find((t) => t.accountId === tiktok.id)?.reason, 'advanced');
});

test('scheduling puts the post on the calendar and publishes it once when its time comes', async () => {
  const id = await approved('Scheduled post');
  const writes = facebook();
  const at = inMinutes(30);
  const rows = await queue.schedulePublication(supervisor, id, [page.id], at);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'queued');
  const item = (await ws.getContent(id))!;
  assert.equal(item.status, 'scheduled');
  assert.equal(item.scheduledAt, at);
  assert.equal(item.planIds.length, 1, 'the calendar plan exists for alerts and sync');

  assert.equal(await queue.runDuePublications(new Date()), 0, 'nothing goes out early');
  assert.equal(writes.length, 0);
  const due = new Date(Date.parse(at) + 30_000);
  assert.equal(await queue.runDuePublications(due), 1);
  assert.equal(await queue.runDuePublications(due), 0, 'a sent row is not sent again');
  assert.equal(writes.length, 1);
  assert.match(writes[0], /page-1\/photos/);
  const [row] = await store.contentQueue(id);
  assert.equal(row.state, 'sent');
  assert.ok(row.jobId);
  assert.equal((await ws.getContent(id))?.status, 'published');
});

test('creators cannot publish; a publisher schedules a draft directly, which approves it', async () => {
  const id = await approved('Permissions');
  await assert.rejects(() => queue.schedulePublication(creator, id, [page.id], inMinutes(30)), /صلاحيت/);
  await assert.rejects(() => queue.publishNow(creator, id, [page.id]), /صلاحية/);
  const draft = await ws.createContent(creator, { title: 'Draft', channels: ['facebook'], captions: {}, creative });
  await assert.rejects(() => queue.schedulePublication(creator, draft.id, [page.id], inMinutes(30)), /صلاحيت/);
  await queue.schedulePublication(admin, draft.id, [page.id], inMinutes(30));
  assert.equal((await ws.getContent(draft.id))!.status, 'scheduled');
  assert.ok((await ws.listEvents(draft.id)).some((event) => event.to === 'approved' && event.actorId === admin.id));
  await queue.cancelPublication(admin, draft.id);
  await assert.rejects(() => queue.schedulePublication(admin, id, [tiktok.id], inMinutes(30)), /منصات هذا المنشور/);
  const both = await approved('Both platforms', ['facebook', 'tiktok']);
  await assert.rejects(() => queue.schedulePublication(admin, both, [tiktok.id], inMinutes(30)), /من هنا/, 'TikTok keeps its own options on the post page');
});

test('rescheduling moves the publication; taking the post off the calendar cancels it', async () => {
  const id = await approved('Moved post');
  const writes = facebook();
  await queue.schedulePublication(admin, id, [page.id], inMinutes(30));
  const later = inMinutes(120);
  await ws.transition(admin, id, 'scheduled', { scheduledAt: later });
  assert.equal((await store.contentQueue(id))[0].publishAt, later);
  await ws.transition(admin, id, 'approved', {});
  assert.equal((await store.contentQueue(id))[0].state, 'cancelled');
  assert.equal(await queue.runDuePublications(new Date(Date.parse(later) + 60_000)), 0);
  assert.equal(writes.length, 0);
});

test('a publication the server missed by hours waits for a person instead of going out late', async () => {
  const id = await approved('Missed post');
  const writes = facebook();
  const at = inMinutes(30);
  await queue.schedulePublication(admin, id, [page.id], at);
  await queue.runDuePublications(new Date(Date.parse(at) + 7 * 3600_000));
  const [row] = await store.contentQueue(id);
  assert.equal(row.state, 'failed');
  assert.match(row.error ?? '', /manually/);
  assert.equal(writes.length, 0);
});

test('a scheduler who lost publishing permission does not publish', async () => {
  const id = await approved('Revoked');
  const writes = facebook();
  const at = inMinutes(30);
  await queue.schedulePublication(supervisor, id, [page.id], at);
  await db.run('UPDATE users SET permission_overrides=? WHERE id=?', [JSON.stringify({ 'content.publish': false }), supervisor.id]);
  try {
    await queue.runDuePublications(new Date(Date.parse(at) + 30_000));
    assert.equal((await store.contentQueue(id))[0].state, 'failed');
    assert.equal(writes.length, 0);
  } finally {
    await db.run('UPDATE users SET permission_overrides=? WHERE id=?', ['{}', supervisor.id]);
  }
});

test('publishing now replaces a waiting publication to the same account', async () => {
  const id = await approved('Now');
  const writes = facebook();
  await queue.schedulePublication(admin, id, [page.id], inMinutes(30));
  const [result] = await queue.publishNow(admin, id, [page.id]);
  assert.equal(result.job?.state, 'published');
  assert.equal((await store.contentQueue(id))[0].state, 'cancelled');
  assert.equal(await queue.runDuePublications(new Date(Date.now() + 3600_000)), 0);
  assert.equal(writes.length, 1);
});

test('the publishing board lists accounts and only the posts the person can see', async () => {
  const board = await queue.publishingBoard(supervisor);
  assert.ok(board.accounts.some((a) => a.id === page.id && a.auto));
  assert.ok(board.accounts.some((a) => a.id === tiktok.id && !a.auto));
  assert.ok(board.queue.length > 0);
  assert.ok(board.jobs.every((job) => !('remoteId' in job)));
});

test('the publisher publishes a draft straight away; that publish is the approval', async () => {
  const draft = await ws.createContent(supervisor, { title: 'Straight out', channels: ['facebook'], captions: { facebook: 'Straight out caption' }, creative });
  const writes = facebook();
  const [result] = await queue.publishNow(supervisor, draft.id, [page.id]);
  assert.equal(result.error, undefined);
  assert.equal(writes.length, 1);
  const events = await ws.listEvents(draft.id);
  assert.ok(events.some((event) => event.from === 'draft' && event.to === 'approved' && event.actorId === supervisor.id));
  assert.equal((await ws.getContent(draft.id))!.status, 'published');
});

test('two pages of the same platform both go out: the first going live does not cancel the second', async () => {
  const second = await accounts.registerAccount('facebook', 'page-2', 'Engosoft KSA', admin.id, 'fb-queue-2', ['pages_manage_posts']);
  await store.saveSecret('fb-queue-2', { accessToken: 'page-token-2', expiresAt: Date.now() + 3600_000, scopes: ['pages_manage_posts'] });
  const id = await approved('Two pages');
  const writes = facebook();
  const at = inMinutes(30);
  await queue.schedulePublication(supervisor, id, [page.id, second.id], at);
  assert.equal(await queue.runDuePublications(new Date(Date.parse(at) + 30_000)), 2);
  assert.equal(writes.length, 2);
  assert.deepEqual((await store.contentQueue(id)).map((row) => row.state).sort(), ['sent', 'sent']);
});

test('a scheduled Facebook Story preserves the vertical media and uses photo_stories instead of a feed post', async () => {
  const { attachImage } = await import('../server/social/media');
  const item = await ws.createContent(admin, { title: 'Story', channels: ['facebook'], captions: {}, creative: null });
  const image = await attachImage(item.id, await sharp({ create: { width: 1080, height: 1920, channels: 3, background: '#0046ff' } }).jpeg().toBuffer());
  const at = inMinutes(40);
  await queue.schedulePreparedPublications(admin, item.id, [{ contentId: item.id, accountId: page.id, kind: 'story', mode: 'direct', consent: true, media: [image] }], at);
  const [planned] = await store.contentQueue(item.id);
  assert.equal(planned.kind, 'story');
  assert.deepEqual(planned.media, [{ url: image.url }]);
  const writes: { endpoint: string; payload: any }[] = [];
  globalThis.fetch = async (url, init) => {
    const endpoint = new URL(String(url)).pathname.split('/').at(-1)!;
    writes.push({ endpoint, payload: JSON.parse(String(init?.body)) });
    if (endpoint === 'photos') return Response.json({ id: 'story-photo' });
    if (endpoint === 'photo_stories') return Response.json({ success: true, post_id: 'story-post' });
    throw new Error(`Unexpected Facebook endpoint: ${endpoint}`);
  };
  assert.equal(await queue.runDuePublications(new Date(Date.parse(at) + 1000)), 1);
  assert.deepEqual(writes.map(write => write.endpoint), ['photos', 'photo_stories']);
  assert.equal(writes[0].payload.published, false);
  assert.deepEqual(writes[1].payload, { photo_id: 'story-photo' });
  assert.equal((await ws.getContent(item.id))?.status, 'published');
});

test('Facebook attaches carousel images in the chosen order', async () => {
  const { attachImage } = await import('../server/social/media');
  const { publish } = await import('../server/social/publishing');
  const item = await ws.createContent(admin, { title: 'Carousel', channels: ['facebook'], captions: { facebook: 'Slides' }, creative: null });
  const photos = [];
  for (const background of ['#aaf435', '#358af4']) photos.push(await attachImage(item.id, await sharp({ create: { width: 64, height: 64, channels: 3, background } }).jpeg().toBuffer()));
  const chosen = photos.reverse();
  const ids: string[] = [];
  globalThis.fetch = async (url, init) => {
    const endpoint = new URL(String(url)).pathname.split('/').at(-1);
    if (init?.method !== 'POST') return Response.json({ id: 'carousel-id', is_published: true });
    const payload = JSON.parse(String(init.body));
    if (endpoint === 'photos') {
      const photo = new URL(payload.url).pathname.split('/').at(-1)!;
      ids.push(photo);
      assert.equal(payload.published, false);
      return Response.json({ id: photo });
    }
    assert.equal(endpoint, 'feed');
    assert.deepEqual(payload.attached_media, chosen.map(photo => ({ media_fbid: photo.id })));
    return Response.json({ id: 'carousel-id' });
  };
  const job = await publish(admin, { contentId: item.id, accountId: page.id, kind: 'carousel', mode: 'direct', consent: true, media: chosen });
  assert.equal(job.state, 'published');
  assert.deepEqual(ids, chosen.map(photo => photo.id));
  await assert.rejects(() => publish(admin, { contentId: item.id, accountId: page.id, kind: 'story', mode: 'direct', consent: true, media: [chosen[0]] }), /different format/);
});

test('Instagram confirms Stories through the active Stories collection', async () => {
  const { attachImage } = await import('../server/social/media');
  const { checkJob, publish } = await import('../server/social/publishing');
  const ig = await accounts.registerAccount('instagram', 'ig-story', 'Instagram', admin.id, 'ig-story-test', ['instagram_content_publish']);
  await store.saveSecret('ig-story-test', { accessToken: 'instagram-token', expiresAt: Date.now() + 3600_000, scopes: ['instagram_content_publish'] });
  const item = await ws.createContent(admin, { title: 'Instagram Story', channels: ['instagram'], captions: { instagram: 'Feed caption' }, creative: null });
  const image = await attachImage(item.id, await sharp({ create: { width: 1080, height: 1920, channels: 3, background: '#fa6377' } }).jpeg().toBuffer());
  const paths: string[] = [];
  globalThis.fetch = async (url, init) => {
    const endpoint = new URL(String(url)).pathname.split('/').at(-1)!;
    paths.push(endpoint);
    if (endpoint === 'content_publishing_limit') return Response.json({ data: [] });
    if (endpoint === 'media' && init?.method === 'POST') {
      const payload = JSON.parse(String(init.body));
      assert.equal(payload.media_type, 'STORIES');
      assert.equal(payload.caption, undefined);
      return Response.json({ id: 'story-container' });
    }
    if (endpoint === 'story-container') return Response.json({ status_code: 'FINISHED' });
    if (endpoint === 'media_publish') return Response.json({ id: 'instagram-story-post' });
    if (endpoint === 'stories') return Response.json({ data: [{ id: 'instagram-story-post' }] });
    throw new Error(`Unexpected Instagram endpoint: ${endpoint}`);
  };
  const job = await publish(admin, { contentId: item.id, accountId: ig.id, kind: 'story', mode: 'direct', consent: true, media: [image] });
  assert.equal(job.phase, 'instagram_story_container');
  await db.run('UPDATE social_publish_jobs SET updated_at=? WHERE id=?', [new Date(Date.now() - 61_000).toISOString(), job.id]);
  const confirmed = await checkJob(job.id);
  assert.equal(confirmed.state, 'published');
  assert.equal(confirmed.externalId, 'instagram-story-post');
  assert.deepEqual(paths, ['content_publishing_limit', 'media', 'story-container', 'media_publish', 'stories']);
});

/** A post of several pages, as the course schedule saves it. */
async function scheduleItem(title: string, count = 4) {
  const { randomUUID } = await import('node:crypto');
  mkdirSync(join(directory, 'uploads'), { recursive: true });
  const feed: string[] = [];
  for (let i = 0; i < count; i++) {
    const name = `${randomUUID()}.png`;
    await sharp({ create: { width: 1080, height: 1350, channels: 3, background: { r: 10 * i, g: 60, b: 200 } } }).png().toFile(join(directory, 'uploads', name));
    feed.push(`/api/uploads/${name}`);
  }
  return ws.createContent(admin, { title, channels: ['facebook'], captions: { facebook: 'caption' }, creative: { requestId: 'schedule', directionId: 'schedule', imageUrl: feed[0], sizes: { 'facebook-feed': feed[0] }, pages: { feed } } as never });
}
function countingFacebook() {
  const photos: string[] = [], posts: unknown[] = [];
  globalThis.fetch = async (url, init) => {
    if (init?.method === 'POST') {
      if (String(url).includes('/photos')) { photos.push(String(url)); return Response.json({ id: `photo-${photos.length}` }); }
      posts.push(init.body); return Response.json({ id: 'page-1_post-9' });
    }
    return Response.json({ id: 'page-1_post-9', is_published: true, permalink_url: 'https://facebook.com/page-1_post-9' });
  };
  return { photos, posts };
}

test('a course schedule published the simple way goes out as a carousel with every page', async () => {
  const item = await scheduleItem('Schedule now');
  assert.equal((await queue.publishTargets(item)).find((t) => t.accountId === page.id)?.kind, 'carousel');
  const sent = countingFacebook();
  const [result] = await queue.publishNow(admin, item.id, [page.id]);
  assert.equal(result.error, undefined);
  assert.equal(result.job?.kind, 'carousel');
  assert.equal(sent.photos.length, 4, 'all four pages are uploaded');
  assert.equal(sent.posts.length, 1, 'as one post');
});

test('a schedule queued as one image before the fix is sent with every page', async () => {
  const item = await scheduleItem('Schedule queued', 3);
  await queue.schedulePublication(admin, item.id, [page.id], inMinutes(5));
  await db.run("UPDATE social_publish_queue SET kind='image', media_json=?, publish_at=? WHERE content_id=?", [JSON.stringify([{ url: item.creative!.imageUrl }]), inMinutes(-1), item.id]);
  const sent = countingFacebook();
  await queue.runDuePublications();
  assert.equal(sent.photos.length, 3);
});

test('more pages than the platform takes is refused, never cut to one image', async () => {
  const item = await scheduleItem('Too many', 11);
  assert.equal((await queue.publishTargets(item)).find((t) => t.accountId === page.id)?.reason, 'too_many_pages');
  await assert.rejects(queue.publishNow(admin, item.id, [page.id]), /عدد صفحات/);
});

test('a publisher adds a platform at publishing time; others cannot, and nothing is removed', async () => {
  const item = await ws.createContent(admin, { title: 'Add platform', channels: ['whatsapp'], captions: { whatsapp: 'one text' }, creative });
  await assert.rejects(queue.addPublishingChannels(creator, item.id, ['facebook']));
  const added = await queue.addPublishingChannels(admin, item.id, ['facebook']);
  assert.deepEqual(added.channels, ['whatsapp', 'facebook']);
  facebook();
  assert.equal((await queue.publishNow(admin, item.id, [page.id]))[0].error, undefined, 'the one caption serves the added platform');
});

test('each platform carries its own page size, and a chosen size wins', async () => {
  const { carouselPages, carouselSizes } = await import('../src/domain/output-presets');
  const creative = { pages: { feed: ['f1', 'f2'], square: ['s1', 's2', 's3'], story: ['v1', 'v2'] } };
  assert.deepEqual(carouselPages(creative, 'facebook'), ['s1', 's2', 's3']);
  assert.deepEqual(carouselPages(creative, 'instagram'), ['f1', 'f2']);
  assert.deepEqual(carouselPages(creative, 'facebook', 'feed'), ['f1', 'f2']);
  assert.deepEqual(carouselSizes({ pages: { square: ['s1', 's2'] } }, 'instagram'), ['square'], 'only sizes that were drawn');
  assert.deepEqual(carouselSizes({ pages: { feed: ['f1'] } }, 'facebook'), [], 'one page is a single image');
});

test('a schedule with both sizes goes to the Facebook page in the square pages, and in 4:5 when that is chosen', async () => {
  const { randomUUID } = await import('node:crypto');
  const draw = async (height: number, count: number) => Promise.all(Array.from({ length: count }, async (_, i) => {
    const name = `${randomUUID()}.png`;
    await sharp({ create: { width: 1080, height, channels: 3, background: { r: 20 * i, g: height % 255, b: 90 } } }).png().toFile(join(directory, 'uploads', name));
    return `/api/uploads/${name}`;
  }));
  const pages = { feed: await draw(1350, 2), square: await draw(1080, 3) };
  const make = () => ws.createContent(admin, { title: 'Two sizes', channels: ['facebook'], captions: { facebook: 'caption' }, creative: { requestId: 'schedule', directionId: 'schedule', imageUrl: pages.feed[0], pages } } as never);
  let sent = countingFacebook();
  await queue.publishNow(admin, (await make()).id, [page.id]);
  assert.equal(sent.photos.length, 3, 'square by default on Facebook');
  const chosen = await make();
  await queue.schedulePreparedPublications(admin, chosen.id, [{ contentId: chosen.id, accountId: page.id, kind: 'carousel', media: pages.feed.map((url) => ({ url })), mode: 'direct', consent: true } as never], inMinutes(5));
  await db.run('UPDATE social_publish_queue SET publish_at=? WHERE content_id=?', [inMinutes(-1), chosen.id]);
  sent = countingFacebook();
  await queue.runDuePublications();
  assert.equal(sent.photos.length, 2, 'the chosen 4:5 pages');
});

test('several uploaded designs are saved as one carousel post and go out in their order', async () => {
  const { randomUUID } = await import('node:crypto');
  const { uploadedCreative, uploadPageSize, carouselIssues } = await import('../src/domain/upload-carousel');
  mkdirSync(join(directory, 'uploads'), { recursive: true });
  const urls: string[] = [];
  for (let i = 0; i < 3; i++) {
    const name = `${randomUUID()}.png`;
    await sharp({ create: { width: 1080, height: 1080, channels: 3, background: { r: 40 * i, g: 90, b: 160 } } }).png().toFile(join(directory, 'uploads', name));
    urls.push(`/api/uploads/${name}`);
  }
  const square = Array.from({ length: 3 }, () => ({ width: 1080, height: 1080 }));
  const creative = uploadedCreative(urls, square);
  assert.deepEqual(creative.pages, { square: urls }, 'all square images are square pages');
  assert.equal(creative.imageUrl, urls[0], 'the first image is the cover');
  assert.equal(uploadedCreative(urls.slice(0, 1), square).pages, undefined, 'one image stays a single post');
  assert.equal(uploadPageSize([{ width: 1080, height: 1350 }, { width: 1080, height: 1080 }]), 'feed');
  assert.deepEqual(carouselIssues(['facebook', 'instagram'], square), []);
  assert.equal(carouselIssues(['instagram'], [{ width: 1080, height: 1920 }, { width: 1080, height: 1080 }]).length, 1, 'a 9:16 image is flagged for Instagram');
  assert.match(carouselIssues(['facebook', 'x'], square)[0].en, /^x /, 'X takes no carousel from here');

  const item = await ws.createContent(admin, { title: 'Uploaded carousel', channels: ['facebook'], captions: { facebook: 'caption' }, creative: creative as never });
  const target = (await queue.publishTargets(item)).find((t) => t.accountId === page.id);
  assert.equal(target?.kind, 'carousel');
  const sent = countingFacebook();
  const [result] = await queue.publishNow(admin, item.id, [page.id]);
  assert.equal(result.error, undefined);
  assert.equal(result.job?.kind, 'carousel');
  assert.equal(sent.photos.length, 3, 'every uploaded image is sent');
  assert.equal(sent.posts.length, 1, 'as one post');
});
