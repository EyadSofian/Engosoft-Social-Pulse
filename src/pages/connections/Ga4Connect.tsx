import { useCallback, useEffect, useState } from 'react';
import { BarChart3, Unplug } from 'lucide-react';
import { Button } from '../../components/ui/Button';
import { useI18n } from '../../i18n/I18nProvider';
import { api, errorMessage } from '../../lib/api';

interface Ga4State {
  oauthConfigured: boolean;
  source: 'env' | 'oauth' | null;
  connected: boolean;
  propertyId: string | null;
  propertyName: string | null;
  connectedBy: string | null;
  properties: { id: string; name: string; account: string }[];
  error?: string | null;
}

/**
 * Connect Google Analytics for the website card — the company Google account,
 * once, then the website's GA4 property. Tokens never reach the browser.
 */
export function Ga4Connect({ onChanged }: { onChanged: () => void }) {
  const { t } = useI18n();
  const [state, setState] = useState<Ga4State | null>(null);
  const [choice, setChoice] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    api<Ga4State>('/api/ga4')
      .then((next) => { setState(next); setChoice(next.propertyId ?? ''); })
      .catch((e) => setError(errorMessage(e, t('Could not read the Google Analytics connection.', 'تعذّر قراءة ربط Google Analytics.'))));
  }, [t]);
  useEffect(load, [load]);

  const act = async (run: () => Promise<unknown>) => {
    setBusy(true); setError('');
    try { await run(); load(); onChanged(); }
    catch (e) { setError(errorMessage(e, t('Request failed.', 'تعذّر تنفيذ الطلب.'))); }
    finally { setBusy(false); }
  };

  if (!state) return error ? <p className="u-sm" data-tone="danger">{error}</p> : null;
  if (state.source === 'env') {
    return <p className="u-xs u-muted">{t('Connected through the server variables.', 'مربوط من متغيرات الخادم.')}</p>;
  }
  if (!state.oauthConfigured) {
    return <p className="u-xs u-muted">{t('Google OAuth is not set up on the server yet.', 'Google OAuth لسه مش متعدّ على الخادم.')}</p>;
  }

  return (
    <div className="u-stack u-stack--xs">
      {!state.connected ? (
        <>
          <p className="u-sm">{t('Connect the company Google account that can see the website in Google Analytics. Read-only.', 'اربط حساب Google بتاع الشركة اللي شايف الموقع في Google Analytics. قراءة فقط.')}</p>
          <span className="u-row">
            <Button variant="primary" icon={<BarChart3 size={15} />} onClick={() => { window.location.href = '/api/oauth/ga4/start'; }}>
              {t('Connect Google Analytics', 'ربط Google Analytics')}
            </Button>
          </span>
        </>
      ) : (
        <>
          <p className="u-sm">
            {state.propertyId
              ? t(`Reading ${state.propertyName ?? state.propertyId}.`, `بيقرا ${state.propertyName ?? state.propertyId}.`)
              : t('Connected. Choose the website’s GA4 property:', 'مربوط. اختار الـ GA4 property بتاعة الموقع:')}
            {state.connectedBy ? <span className="u-muted"> · {t(`Connected by ${state.connectedBy}`, `ربطه ${state.connectedBy}`)}</span> : null}
          </p>
          {state.properties.length > 0 && (
            <span className="u-row u-row--wrap">
              <select className="ui-input" value={choice} onChange={(event) => setChoice(event.target.value)} aria-label={t('GA4 property', 'GA4 property')}>
                <option value="" disabled>{t('Choose a property', 'اختار property')}</option>
                {state.properties.map((property) => (
                  <option key={property.id} value={property.id}>
                    {property.name}{property.account ? ` — ${property.account}` : ''} ({property.id})
                  </option>
                ))}
              </select>
              <Button variant="primary" busy={busy} disabled={!choice || choice === state.propertyId} onClick={() => void act(() => api('/api/ga4/property', { body: { propertyId: choice } }))}>
                {t('Use and sync', 'استخدمها وزامن')}
              </Button>
            </span>
          )}
          {state.properties.length === 0 && !state.error && (
            <p className="u-xs u-muted">{t('This Google account sees no GA4 property. Connect an account with access to the website.', 'حساب Google ده مش شايف أي GA4 property. اربط حساب عنده صلاحية على الموقع.')}</p>
          )}
          {state.error && <p className="u-sm" data-tone="danger">{state.error}</p>}
          <span className="u-row">
            <Button variant="ghost" size="sm" icon={<Unplug size={14} />} busy={busy} onClick={() => void act(() => api('/api/ga4', { method: 'DELETE' }))}>
              {t('Disconnect', 'فك الربط')}
            </Button>
          </span>
        </>
      )}
      {error && <p className="u-sm" data-tone="danger">{error}</p>}
    </div>
  );
}
