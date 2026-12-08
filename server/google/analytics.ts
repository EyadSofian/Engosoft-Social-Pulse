/**
 * Google Analytics (GA4) for the website card, connected from the screen.
 *
 * The website card only ever read four server variables (a GA4 property, an
 * OAuth client and a refresh token pulled by hand), none of which were set in
 * production — so the website had no visits at all and every reader (the
 * dashboard, the Qodo agent) saw an empty sync. This lets a manager connect
 * the company Google account from Connections instead: the same Google OAuth
 * client and the same registered callback as the Drive connection
 * (/api/oauth/drive/callback, told apart by the saved state's mode), with the
 * analytics.readonly scope only, then pick the GA4 property.
 *
 * One connection for the whole team, stored encrypted like every other grant.
 * The four variables still win when all of them are set.
 */
import { db } from '../db.js';
import { loadSecret, saveSecret } from '../social/store.js';
import { request } from '../social/http.js';
import { googleConfig } from './client.js';

export const GA4_SCOPE = 'https://www.googleapis.com/auth/analytics.readonly';
export const GA4_SECRET = 'google-analytics:workspace';

export interface Ga4Property { id: string; name: string; account: string }
export interface Ga4Grant {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scopes: string[];
  connectedBy?: string;
  propertyId?: string;
  propertyName?: string;
}

const ENV_KEYS = ['GA4_PROPERTY_ID', 'GOOGLE_ANALYTICS_CLIENT_ID', 'GOOGLE_ANALYTICS_CLIENT_SECRET', 'GOOGLE_ANALYTICS_REFRESH_TOKEN'] as const;
/** True when the four server variables are all set; they take precedence over the screen connection. */
export const ga4FromEnv = () => ENV_KEYS.every((key) => Boolean(process.env[key]?.trim()));

export const loadGa4Grant = () => loadSecret<Ga4Grant>(GA4_SECRET);
export const saveGa4Grant = (grant: Ga4Grant) => saveSecret(GA4_SECRET, grant);
export async function forgetGa4Grant() { await db.run('DELETE FROM social_credentials WHERE id=?', [GA4_SECRET]); }

/** A GA4 property id is digits; the Admin API names it `properties/123`. */
export function cleanPropertyId(value: unknown): string | null {
  const id = String(value ?? '').trim().replace(/^properties\//, '');
  return /^\d{1,20}$/.test(id) ? id : null;
}

/** A fresh access token for the saved grant, renewed with the company Google client. */
export async function ga4AccessToken(grant: Ga4Grant): Promise<string> {
  if (grant.expiresAt > Date.now() + 300_000) return grant.accessToken;
  const config = googleConfig();
  const value = await request<{ access_token?: string; expires_in?: number; refresh_token?: string }>('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: grant.refreshToken, client_id: config.client!, client_secret: config.secret! }),
  });
  if (!value.access_token) throw new Error('تعذّر تجديد تفويض Google Analytics. أعد الربط من صفحة الربط.');
  await saveGa4Grant({ ...grant, accessToken: value.access_token, refreshToken: value.refresh_token || grant.refreshToken, expiresAt: Date.now() + Number(value.expires_in || 3600) * 1000 });
  return value.access_token;
}

/** Every GA4 property the connected Google account can read. */
export async function listGa4Properties(accessToken: string): Promise<Ga4Property[]> {
  const out: Ga4Property[] = [];
  let pageToken = '';
  do {
    const query = new URLSearchParams({ pageSize: '200', ...(pageToken ? { pageToken } : {}) });
    const page = await request<{ accountSummaries?: { displayName?: string; propertySummaries?: { property?: string; displayName?: string }[] }[]; nextPageToken?: string }>(
      `https://analyticsadmin.googleapis.com/v1beta/accountSummaries?${query}`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    for (const account of page.accountSummaries ?? []) {
      for (const property of account.propertySummaries ?? []) {
        const id = cleanPropertyId(property.property);
        if (id) out.push({ id, name: property.displayName || id, account: account.displayName || '' });
      }
    }
    pageToken = page.nextPageToken || '';
  } while (pageToken);
  return out;
}

/**
 * What the GA4 sync reads with: the server variables when all four are set,
 * otherwise the screen connection. `null` with a reason when neither is ready.
 */
export async function ga4Source(): Promise<{ propertyId: string; accessToken: () => Promise<string>; via: 'env' | 'oauth' } | { reason: string }> {
  if (ga4FromEnv()) {
    return {
      via: 'env',
      propertyId: process.env.GA4_PROPERTY_ID!.trim(),
      accessToken: async () => {
        const token = await request<{ access_token: string }>('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id: process.env.GOOGLE_ANALYTICS_CLIENT_ID!.trim(),
            client_secret: process.env.GOOGLE_ANALYTICS_CLIENT_SECRET!.trim(),
            refresh_token: process.env.GOOGLE_ANALYTICS_REFRESH_TOKEN!.trim(),
            grant_type: 'refresh_token',
          }),
        });
        return token.access_token;
      },
    };
  }
  let grant: Ga4Grant | undefined;
  try { grant = await loadGa4Grant(); } catch { grant = undefined; }
  if (!grant?.refreshToken) return { reason: 'Google Analytics مش مربوط. اضغط «ربط Google Analytics» في كارت الموقع بصفحة الربط.' };
  if (!grant.propertyId) return { reason: 'Google Analytics مربوط، فاضل تختار الـ GA4 property بتاعة الموقع من كارت الموقع بصفحة الربط.' };
  const saved = grant;
  return { via: 'oauth', propertyId: saved.propertyId!, accessToken: () => ga4AccessToken(saved) };
}
