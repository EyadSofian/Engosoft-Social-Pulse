import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { api, ApiError, UPLOAD_STALLED } from '../src/lib/api';

const originalFetch = globalThis.fetch;
after(() => { globalThis.fetch = originalFetch; });
/** A request whose upload never finishes: it only ends when the caller gives up. */
const stalled = (_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));

test('a design request that stalls is sent again on a fresh connection', async () => {
  let calls = 0;
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => (++calls === 1 ? stalled(url, init) : Response.json({ jobId: 'job-1' }, { status: 202 }))) as typeof fetch;
  assert.deepEqual(await api<{ jobId: string }>('/api/ai/full-creative', { body: { prompt: 'x' }, timeoutMs: 50, attempts: 3 }), { jobId: 'job-1' });
  assert.equal(calls, 2);
});
test('the platform cutting the request (502 without JSON) is retried; a JSON refusal is not', async () => {
  let calls = 0;
  globalThis.fetch = (async () => (++calls === 1 ? new Response('upstream timeout', { status: 502 }) : Response.json({ jobId: 'job-2' }, { status: 202 }))) as typeof fetch;
  assert.equal((await api<{ jobId: string }>('/api/ai/full-creative', { body: {}, timeoutMs: 1000, attempts: 2 })).jobId, 'job-2');
  calls = 0;
  globalThis.fetch = (async () => { calls++; return Response.json({ error: 'بلغت الحد المؤقت' }, { status: 429 }); }) as typeof fetch;
  await assert.rejects(api('/api/ai/full-creative', { body: {}, timeoutMs: 1000, attempts: 3 }), /بلغت الحد المؤقت/);
  assert.equal(calls, 1, 'the server answered: nothing is sent twice');
});
test('a request that keeps stalling ends with a clear message instead of spinning', async () => {
  let calls = 0;
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => { calls++; return stalled(url, init); }) as typeof fetch;
  await assert.rejects(api('/api/ai/full-creative', { body: {}, timeoutMs: 30, attempts: 2 }), (e: unknown) => e instanceof ApiError && e.message === UPLOAD_STALLED && e.status === 0);
  assert.equal(calls, 2);
});
test('without a timeout a request is sent once, as before', async () => {
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw new TypeError('Failed to fetch'); }) as typeof fetch;
  await assert.rejects(api('/api/content'), /تعذّر الوصول إلى الخادم/);
  assert.equal(calls, 1);
});
