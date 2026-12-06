import { clientErrorDetails, sanitizeClientDiagnostic, type ClientDiagnostic, type ClientErrorOrigin, type ClientErrorScope } from '../shared/clientDiagnostics';
const endpoint = '/api/client-diagnostics';
const recent = new Map<string, number>();
/** The open conversation, set by the shell; the address bar is only a fallback. */
let diagnosticsThreadId: string | null = null;
export function setDiagnosticsThread(threadId: string | null) { diagnosticsThreadId = threadId; }
// Benign categories that can fire on every frame: counted here, uploaded once per browser per day.
const countedOnly = new Set<ClientDiagnostic['code']>(['resize_observer_loop']);
const noiseKey = 'codex-web-client-noise:v1';
const noiseSeen = new Set<string>();
/** Count an occurrence; true only for the first of the day (also when storage is unavailable). */
function firstNoiseToday(code: string): boolean {
  const day = new Date().toISOString().slice(0, 10);
  let seen = noiseSeen.has(`${day}:${code}`) ? 1 : 0;
  try {
    const saved = JSON.parse(localStorage.getItem(noiseKey) ?? 'null') as { day?: unknown; counts?: Record<string, unknown> } | null;
    const counts = saved?.day === day && saved.counts && typeof saved.counts === 'object' ? saved.counts : {};
    seen = Math.max(seen, Number(counts[code]) || 0);
    localStorage.setItem(noiseKey, JSON.stringify({ day, counts: { ...counts, [code]: Math.min(seen + 1, 1e6) } }));
  } catch { /* Storage disabled: the in-memory mark still limits this page to one upload. */ }
  noiseSeen.add(`${day}:${code}`);
  return seen === 0;
}
const cacheKey = () => {
  try { return `codex-web-client-errors:v1:${localStorage.getItem('codex-web-user-id') ?? 'unknown'}`; }
  catch { return 'codex-web-client-errors:v1:unknown'; }
};
function diagnosticId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
type SavedError = { time: string; pending: boolean; diagnostic: ClientDiagnostic };
function stored(key = cacheKey()): SavedError[] {
  try {
    const rows: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(rows) ? rows.slice(-10).flatMap(row => {
      const diagnostic = sanitizeClientDiagnostic(row?.diagnostic);
      return diagnostic ? [{ time: typeof row.time === 'string' ? row.time.slice(0, 30) : '', pending: row.pending === true, diagnostic }] : [];
    }) : [];
  } catch { return []; }
}
function remember(diagnostic: ClientDiagnostic, pending: boolean, key: string) {
  try {
    const rows = stored(key).filter(row => row.diagnostic.id !== diagnostic.id);
    rows.push({ time: new Date().toISOString(), pending, diagnostic });
    localStorage.setItem(key, JSON.stringify(rows.slice(-10)));
  } catch { /* Private mode / full storage must not break recovery. */ }
}
async function upload(diagnostic: ClientDiagnostic, key: string) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(endpoint, { method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(diagnostic),
      keepalive: true, signal: controller.signal });
    if (response.ok) remember(diagnostic, false, key);
  } catch { /* Retained locally for the next load; never retry in a loop. */ }
  finally { window.clearTimeout(timer); }
}
/** Reporting itself is a no-throw path, including disabled browser storage. */
export function reportClientError(error: unknown, scope: ClientErrorScope, componentStack = '', origin?: ClientErrorOrigin): string | null {
  try {
    const details = clientErrorDetails(error, componentStack, origin);
    if (countedOnly.has(details.code) && !firstNoiseToday(details.code)) return null;
    const build = document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.getAttribute('src') ?? null;
    const threadId = diagnosticsThreadId ?? new URL(location.href).searchParams.get('thread');
    const fingerprint = JSON.stringify([scope, details, build, threadId]);
    const now = Date.now();
    for (const [key, time] of recent) if (now - time > 60000) recent.delete(key);
    if (recent.has(fingerprint) || recent.size >= 12) return null;
    recent.set(fingerprint, now);
    const agent = navigator.userAgent;
    const diagnostic = sanitizeClientDiagnostic({ version: 1, id: diagnosticId(), scope, ...details, build, threadId,
      browser: /Firefox|FxiOS/.test(agent) ? 'firefox' : /Chrome|Chromium|CriOS|Edg/.test(agent) ? 'chromium' : /Safari/.test(agent) ? 'safari' : 'other',
      platform: /iPhone|iPad|iPod/.test(agent) || navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1 ? 'ios' : /Android/.test(agent) ? 'android' : 'desktop',
      viewport: [innerWidth, innerHeight] });
    if (!diagnostic) return null;
    const key = cacheKey();
    remember(diagnostic, true, key);
    void upload(diagnostic, key);
    return diagnostic.id;
  } catch { return null; }
}
export function installClientDiagnostics(): () => void {
  // Browser-generated reports (ResizeObserver, masked cross-origin scripts) have no error object:
  // the message and location are what classify them.
  const error = (event: ErrorEvent) => {
    reportClientError(event.error, 'window', '', { message: event.message, filename: event.filename, lineno: event.lineno, colno: event.colno });
  };
  const rejection = (event: PromiseRejectionEvent) => { reportClientError(event.reason, 'unhandled-rejection'); };
  window.addEventListener('error', error);
  window.addEventListener('unhandledrejection', rejection);
  // Only the matching signed-in user's pending records may be replayed.
  void fetch('/api/auth/me', { credentials: 'same-origin' }).then(response => response.ok ? response.json() : null).then(body => {
    if (body?.data?.username !== localStorage.getItem('codex-web-user-id')) return;
    const key = cacheKey();
    for (const row of stored(key).filter(row => row.pending).slice(-3)) void upload(row.diagnostic, key);
  }).catch(() => {});
  return () => { window.removeEventListener('error', error); window.removeEventListener('unhandledrejection', rejection); };
}
