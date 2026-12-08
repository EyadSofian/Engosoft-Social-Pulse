/**
 * Connect Google Analytics (GA4) from the Connections page, pick the website's
 * property, and sync it at once. See ./analytics.ts for why.
 *
 *   GET    /api/oauth/ga4/start   → Google consent (analytics.readonly), back through /api/oauth/drive/callback
 *   GET    /api/ga4               → connection state and, when connected, the properties to choose from
 *   POST   /api/ga4/property      → choose the property, then sync the website card
 *   DELETE /api/ga4               → forget the connection
 *
 * All of it needs connections.manage, like every other connection.
 */
import { createHash, randomBytes } from 'node:crypto';
import express from 'express';
import { db } from '../db.js';
import { requirePermission } from '../auth.js';
import { request } from '../social/http.js';
import { saveConnectorResult } from '../store.js';
import { syncGA4 } from '../connectors/ga4.js';
import { googleConfig } from './client.js';
import { GA4_SCOPE, cleanPropertyId, forgetGa4Grant, ga4AccessToken, ga4FromEnv, listGa4Properties, loadGa4Grant, saveGa4Grant, type Ga4Grant } from './analytics.js';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
/** The Drive connection's state cookie and callback, shared on purpose: one registered redirect URI. */
const STATE_COOKIE = 'google_calendar_state';

async function syncWebsite() {
  try { await saveConnectorResult(await syncGA4()); } catch { /* the card shows the sync's own message on the next run */ }
}

/**
 * The second half of the consent, called from /api/oauth/drive/callback when the
 * saved state says it was started here. `user` is already checked (active, may
 * manage connections).
 */
export async function completeGa4Connection(req: express.Request, res: express.Response, user: { name?: string; email?: string }) {
  if (req.query.error || typeof req.query.code !== 'string') return res.redirect('/connections?ga4=denied');
  try {
    const config = googleConfig();
    const value = await request<{ access_token?: string; refresh_token?: string; expires_in?: number; scope?: string }>('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: req.query.code, client_id: config.client!, client_secret: config.secret!, redirect_uri: config.redirect }),
    });
    const scopes = (value.scope || '').split(' ');
    if (!value.access_token || !value.refresh_token || !scopes.includes(GA4_SCOPE)) return res.redirect('/connections?ga4=denied');
    const grant: Ga4Grant = { accessToken: value.access_token, refreshToken: value.refresh_token, expiresAt: Date.now() + Number(value.expires_in || 3600) * 1000, scopes, connectedBy: user.name || user.email };
    // One property: take it. Several: the card asks which one is the website.
    const properties = await listGa4Properties(value.access_token).catch(() => []);
    if (properties.length === 1) Object.assign(grant, { propertyId: properties[0].id, propertyName: properties[0].name });
    await saveGa4Grant(grant);
    if (grant.propertyId) await syncWebsite();
    return res.redirect(`/connections?ga4=${grant.propertyId ? 'connected' : properties.length ? 'choose' : 'no_property'}`);
  } catch {
    return res.redirect('/connections?ga4=failed');
  }
}

export function registerGa4Routes(app: express.Express) {
  app.use(['/api/ga4', '/api/oauth/ga4'], (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    // Same cross-origin guard as the Google Calendar routes.
    if (req.method !== 'GET' && req.header('origin')) {
      try {
        const origin = new URL(req.header('origin')!);
        if (origin.origin !== new URL(process.env.APP_URL || 'http://127.0.0.1:4100').origin && origin.host !== req.header('host')) return res.status(403).json({ error: 'Cross-origin request refused.' });
      } catch { return res.status(403).end(); }
    }
    next();
  }, requirePermission('connections.manage'));

  app.get('/api/oauth/ga4/start', async (req, res) => {
    try {
      const config = googleConfig(), state = randomBytes(32).toString('base64url');
      await db.run('DELETE FROM social_oauth_states WHERE expires_at<?', [Date.now()]);
      // provider 'drive' so the shared callback finds it; mode 'ga4' tells it which consent this was.
      await db.run('INSERT INTO social_oauth_states(hash,provider,owner_id,mode,expires_at) VALUES(?,?,?,?,?)', [hash(state), 'drive', req.user!.id, 'ga4', Date.now() + 600_000]);
      res.cookie(STATE_COOKIE, state, { httpOnly: true, secure: config.redirect.startsWith('https:'), sameSite: 'lax', maxAge: 600_000, path: '/api/oauth/drive' });
      const query = new URLSearchParams({ client_id: config.client!, redirect_uri: config.redirect, response_type: 'code', scope: GA4_SCOPE, state, access_type: 'offline', prompt: 'consent', include_granted_scopes: 'false' });
      res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${query}`);
    } catch (e) {
      res.status(503).json({ error: e instanceof Error ? e.message : 'Google OAuth is not configured.' });
    }
  });

  app.get('/api/ga4', async (_req, res) => {
    let oauthConfigured = true;
    try { googleConfig(); } catch { oauthConfigured = false; }
    if (ga4FromEnv()) return res.json({ oauthConfigured, source: 'env', connected: true, propertyId: process.env.GA4_PROPERTY_ID!.trim(), propertyName: null, connectedBy: null, properties: [] });
    let grant: Ga4Grant | undefined;
    try { grant = await loadGa4Grant(); } catch { grant = undefined; }
    if (!grant?.refreshToken) return res.json({ oauthConfigured, source: null, connected: false, propertyId: null, propertyName: null, connectedBy: null, properties: [] });
    let properties: Awaited<ReturnType<typeof listGa4Properties>> = [];
    let error: string | null = null;
    try { properties = await listGa4Properties(await ga4AccessToken(grant)); } catch (e) { error = e instanceof Error ? e.message : 'تعذّر قراءة حسابات Google Analytics.'; }
    res.json({ oauthConfigured, source: 'oauth', connected: true, propertyId: grant.propertyId ?? null, propertyName: grant.propertyName ?? null, connectedBy: grant.connectedBy ?? null, properties, error });
  });

  app.post('/api/ga4/property', express.json(), async (req, res) => {
    if (ga4FromEnv()) return res.status(409).json({ error: 'الـ property محددة من متغيرات الخادم (GA4_PROPERTY_ID).' });
    const propertyId = cleanPropertyId(req.body?.propertyId);
    if (!propertyId) return res.status(400).json({ error: 'اختر GA4 property صحيحة.' });
    const grant = await loadGa4Grant().catch(() => undefined);
    if (!grant?.refreshToken) return res.status(409).json({ error: 'اربط Google Analytics الأول.' });
    try {
      const property = (await listGa4Properties(await ga4AccessToken(grant))).find((candidate) => candidate.id === propertyId);
      if (!property) return res.status(404).json({ error: 'الحساب المربوط مش شايف الـ property دي.' });
      // Re-read: ga4AccessToken may just have renewed and saved the token.
      const current = (await loadGa4Grant()) ?? grant;
      await saveGa4Grant({ ...current, propertyId: property.id, propertyName: property.name });
      await syncWebsite();
      res.json({ propertyId: property.id, propertyName: property.name });
    } catch (e) {
      res.status(502).json({ error: e instanceof Error ? e.message : 'تعذّر الوصول إلى Google Analytics.' });
    }
  });

  app.delete('/api/ga4', async (_req, res) => {
    await forgetGa4Grant();
    await syncWebsite();
    res.json({ ok: true });
  });
}
