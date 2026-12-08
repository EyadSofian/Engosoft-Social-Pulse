/**
 * Connecting Google Analytics from the Connections page: the consent goes
 * through the Drive callback, the grant is stored encrypted, a single property
 * is taken at once, several are offered to choose from, and the website card
 * then syncs real visits — with the server variables still taking precedence.
 */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import express from 'express';
import { once } from 'node:events';

const dir = mkdtempSync(join(tmpdir(), 'ga4-connect-'));
process.env.DATA_FILE = join(dir, 'db.sqlite'); process.env.MEDIA_DIR = dir;
process.env.TOKEN_ENCRYPTION_KEY = randomBytes(32).toString('base64');
process.env.APP_URL = 'http://127.0.0.1:4100';
process.env.GOOGLE_DRIVE_CLIENT_ID = 'test-client'; process.env.GOOGLE_DRIVE_CLIENT_SECRET = 'test-secret';
for (const key of ['GA4_PROPERTY_ID', 'GOOGLE_ANALYTICS_CLIENT_ID', 'GOOGLE_ANALYTICS_CLIENT_SECRET', 'GOOGLE_ANALYTICS_REFRESH_TOKEN']) delete process.env[key];

const auth = await import('../server/auth');
const { db, initDb } = await import('../server/db');
const store = await import('../server/store');
const { registerGoogleCalendarRoutes } = await import('../server/google/routes');
const { registerGa4Routes } = await import('../server/google/analytics-routes');
const analytics = await import('../server/google/analytics');
const { syncGA4 } = await import('../server/connectors/ga4');
await initDb();
const admin = await auth.createUser({ name: 'Marketing Lead', email: 'ga4-admin@example.test', password: 'test-password-123', role: 'admin', departmentId: 'marketing' });
const viewer = await auth.createUser({ name: 'Viewer', email: 'ga4-viewer@example.test', password: 'test-password-123', role: 'creator', departmentId: 'operations' });
const originalFetch = globalThis.fetch;
after(async () => { globalThis.fetch = originalFetch; await db.close(); rmSync(dir, { recursive: true, force: true }); });

/** Google, faked: the token endpoint, the Admin API's properties and the Data API's reports. */
function fakeGoogle(properties: { id: string; name: string }[], calls: string[] = []) {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    if (url.startsWith('https://oauth2.googleapis.com/token')) {
      const body = new URLSearchParams(String(init?.body));
      if (body.get('grant_type') === 'authorization_code') return Response.json({ access_token: 'ga4-access', refresh_token: 'ga4-refresh', expires_in: 3600, scope: analytics.GA4_SCOPE });
      return Response.json({ access_token: 'ga4-renewed', expires_in: 3600 });
    }
    if (url.startsWith('https://analyticsadmin.googleapis.com/v1beta/accountSummaries')) {
      return Response.json({ accountSummaries: [{ displayName: 'Engosoft', propertySummaries: properties.map((p) => ({ property: `properties/${p.id}`, displayName: p.name })) }] });
    }
    if (url.startsWith('https://analyticsdata.googleapis.com/v1beta/properties/')) {
      const body = JSON.parse(String(init?.body));
      if (body.dimensions.some((d: { name: string }) => d.name === 'pagePath')) return Response.json({ rowCount: 1, rows: [{ dimensionValues: [{ value: '20261207' }, { value: '/courses/pmp' }], metricValues: [{ value: '80' }, { value: '31' }, { value: '900' }] }] });
      return Response.json({ rowCount: 1, rows: [{ dimensionValues: [{ value: '20261207' }], metricValues: [{ value: '250' }, { value: '120' }, { value: '70' }] }] });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}

async function serve() {
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { req.user = req.header('X-Viewer') ? viewer : admin; next(); });
  registerGoogleCalendarRoutes(app);
  registerGa4Routes(app);
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { base, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** Runs the consent: start → Google (faked) → the shared Drive callback. Returns where it lands. */
async function connect(base: string) {
  const start = await originalFetch(`${base}/api/oauth/ga4/start`, { redirect: 'manual' });
  assert.equal(start.status, 302);
  const google = new URL(start.headers.get('location')!);
  assert.equal(google.searchParams.get('scope'), analytics.GA4_SCOPE, 'asks for analytics.readonly only');
  assert.equal(google.searchParams.get('redirect_uri'), 'http://127.0.0.1:4100/api/oauth/drive/callback', 'the already-registered callback');
  assert.equal(google.searchParams.get('access_type'), 'offline');
  const cookie = start.headers.get('set-cookie')!.split(';')[0];
  const back = await originalFetch(`${base}/api/oauth/drive/callback?state=${encodeURIComponent(google.searchParams.get('state')!)}&code=consent-code`, { headers: { Cookie: cookie }, redirect: 'manual' });
  assert.equal(back.status, 302);
  return back.headers.get('location');
}

test('with nothing set up, the website card says how to connect instead of syncing nothing', async () => {
  const result = await syncGA4();
  assert.equal(result.status, 'needs_setup');
  assert.match(result.message, /ربط Google Analytics/);
});

test('one property: connect, take it, and the website card fills with real visits', async () => {
  fakeGoogle([{ id: '312345678', name: 'engosoft.com' }]);
  const { base, close } = await serve();
  try {
    assert.equal(await connect(base), '/connections?ga4=connected');
    const grant = await analytics.loadGa4Grant();
    assert.equal(grant?.propertyId, '312345678');
    assert.equal(grant?.connectedBy, 'Marketing Lead');
    const raw = await db.get<{ encrypted_json: string }>('SELECT encrypted_json FROM social_credentials WHERE id=?', [analytics.GA4_SECRET]);
    assert.ok(raw && !raw.encrypted_json.includes('ga4-refresh'), 'the token is stored encrypted');
    assert.deepEqual(await store.getWebsiteDaily(), [{ date: '2026-12-07', views: 250, sessions: 120, engagedSessions: 70 }]);
    const state = await (await originalFetch(`${base}/api/ga4`)).json() as Record<string, unknown>;
    assert.equal(state.connected, true);
    assert.equal(state.propertyName, 'engosoft.com');
    assert.ok(!JSON.stringify(state).includes('ga4-refresh') && !JSON.stringify(state).includes('ga4-access'), 'no token reaches the browser');
  } finally {
    await close();
    await analytics.forgetGa4Grant();
  }
});

test('several properties: the card asks which one, and only one the account can see is accepted', async () => {
  fakeGoogle([{ id: '111', name: 'old site' }, { id: '222', name: 'engosoft.com' }]);
  const { base, close } = await serve();
  try {
    assert.equal(await connect(base), '/connections?ga4=choose');
    assert.match((await syncGA4()).message, /تختار الـ GA4 property/);
    const listed = await (await originalFetch(`${base}/api/ga4`)).json() as { properties: { id: string }[] };
    assert.deepEqual(listed.properties.map((p) => p.id), ['111', '222']);
    const foreign = await originalFetch(`${base}/api/ga4/property`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ propertyId: '999' }) });
    assert.equal(foreign.status, 404);
    const junk = await originalFetch(`${base}/api/ga4/property`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ propertyId: '../x' }) });
    assert.equal(junk.status, 400);
    const chosen = await originalFetch(`${base}/api/ga4/property`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ propertyId: 'properties/222' }) });
    assert.equal(chosen.status, 200);
    assert.equal((await analytics.loadGa4Grant())?.propertyId, '222');
    assert.equal((await syncGA4()).status, 'connected');
  } finally {
    await close();
    await analytics.forgetGa4Grant();
  }
});

test('only someone who manages connections may connect, choose or disconnect; no cross-origin writes', async () => {
  fakeGoogle([{ id: '1', name: 'site' }]);
  const { base, close } = await serve();
  try {
    assert.equal((await originalFetch(`${base}/api/oauth/ga4/start`, { headers: { 'X-Viewer': '1' }, redirect: 'manual' })).status, 403);
    assert.equal((await originalFetch(`${base}/api/ga4`, { headers: { 'X-Viewer': '1' } })).status, 403);
    assert.equal((await originalFetch(`${base}/api/ga4`, { method: 'DELETE', headers: { 'X-Viewer': '1' } })).status, 403);
    assert.equal((await originalFetch(`${base}/api/ga4/property`, { method: 'POST', headers: { Origin: 'https://attacker.test', 'Content-Type': 'application/json' }, body: '{"propertyId":"1"}' })).status, 403);
    // A Drive consent still lands on the calendar, not on the GA4 path.
    assert.equal((await originalFetch(`${base}/api/oauth/drive/callback?state=forged&code=x`)).status, 400);
  } finally {
    await close();
  }
});

test('the server variables still win when all four are set', async () => {
  const calls: string[] = [];
  fakeGoogle([], calls);
  await analytics.saveGa4Grant({ accessToken: 'screen', refreshToken: 'screen-refresh', expiresAt: Date.now() + 3600_000, scopes: [analytics.GA4_SCOPE], propertyId: '555' });
  Object.assign(process.env, { GA4_PROPERTY_ID: '777', GOOGLE_ANALYTICS_CLIENT_ID: 'c', GOOGLE_ANALYTICS_CLIENT_SECRET: 's', GOOGLE_ANALYTICS_REFRESH_TOKEN: 'r' });
  try {
    assert.equal((await syncGA4()).status, 'connected');
    assert.ok(calls.some((url) => url.includes('/properties/777:runReport')));
    assert.ok(!calls.some((url) => url.includes('/properties/555:runReport')));
  } finally {
    for (const key of ['GA4_PROPERTY_ID', 'GOOGLE_ANALYTICS_CLIENT_ID', 'GOOGLE_ANALYTICS_CLIENT_SECRET', 'GOOGLE_ANALYTICS_REFRESH_TOKEN']) delete process.env[key];
    await analytics.forgetGa4Grant();
  }
});

test('an expired screen grant is renewed with the company Google client before reading', async () => {
  const calls: string[] = [];
  fakeGoogle([], calls);
  await analytics.saveGa4Grant({ accessToken: 'old', refreshToken: 'ga4-refresh', expiresAt: Date.now() - 1000, scopes: [analytics.GA4_SCOPE], propertyId: '312345678' });
  try {
    assert.equal((await syncGA4()).status, 'connected');
    assert.equal((await analytics.loadGa4Grant())?.accessToken, 'ga4-renewed');
  } finally {
    await analytics.forgetGa4Grant();
  }
});
