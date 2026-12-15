export class ApiError extends Error {
  status: number;
  details: unknown;
  constructor(message: string, status: number, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

/** Fired when the server says the session has ended; the auth layer shows the login screen. */
export const SESSION_ENDED = 'social-pulse:session-ended';

export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  let response: Response;
  try {
    response = await fetch(`/api${path}`, { ...init, headers });
  } catch {
    throw new ApiError('تعذّر الوصول إلى الخادم. تحقق من الاتصال وحاول مرة أخرى.', 0);
  }
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (response.status === 401) window.dispatchEvent(new Event(SESSION_ENDED));
  if (!response.ok) {
    const message = typeof body.error === 'string' ? body.error : `تعذّر تنفيذ الطلب (HTTP ${response.status}).`;
    throw new ApiError(message, response.status, body);
  }
  return body as T;
}

export const errorMessage = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;

export const UPLOAD_STALLED = 'الرفع وقف في النص: النت بطيء أو بيقطع. اتأكد من الاتصال وجرّب تاني، أو قلّل الصور المرفقة.';

/**
 * JSON call with a full /api path and an optional JSON body (POST when a body is given).
 * `timeoutMs` ends a request that gets no answer in time (an upload stalled on a flaky connection would otherwise
 * spin forever: the platform cuts it only after 5 minutes); `attempts` sends it again on a fresh connection when
 * it stalled or never reached the server. Use attempts only for a request that is safe to send twice.
 */
export async function api<T>(path: string, init: { method?: string; body?: unknown; timeoutMs?: number; attempts?: number } = {}): Promise<T> {
  let response: Response | undefined;
  const body = init.body === undefined ? undefined : JSON.stringify(init.body);
  for (let attempt = 1; !response; attempt++) {
    const controller = init.timeoutMs ? new AbortController() : undefined;
    const timer = controller ? setTimeout(() => controller.abort(), init.timeoutMs) : undefined;
    try {
      response = await fetch(path, {
        method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
        headers: init.body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body, signal: controller?.signal,
      });
    } catch {
      if (attempt < (init.attempts ?? 1)) { await new Promise((resolve) => setTimeout(resolve, 1500 * attempt)); continue; }
      throw new ApiError(controller?.signal.aborted ? UPLOAD_STALLED : 'تعذّر الوصول إلى الخادم. تحقق من الاتصال وحاول مرة أخرى.', 0);
    } finally { if (timer) clearTimeout(timer); }
    // The platform's own answer to a request it cut (502/504 with no JSON): the same as a stalled upload.
    if ([502, 504].includes(response.status) && !response.headers.get('content-type')?.includes('json') && attempt < (init.attempts ?? 1)) { response = undefined; continue; }
  }
  const data = (await response!.json().catch(() => ({}))) as T & { error?: string };
  if (response!.status === 401 && !path.startsWith('/api/auth/')) window.dispatchEvent(new Event(SESSION_ENDED));
  if (!response!.ok) throw new ApiError(typeof data.error === 'string' ? data.error : `HTTP ${response!.status}`, response!.status, data);
  return data;
}
