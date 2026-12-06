// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clientErrorDetails, sanitizeClientDiagnostic } from '../shared/clientDiagnostics';
const id = '12345678-1234-1234-1234-123456789abc';
beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: vi.fn((key: string) => values.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => { values.set(key, value); }),
    clear: vi.fn(() => values.clear())
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
it('retains safe stack coordinates and categories but never exception text, URLs, query strings or extra fields', () => {
  const error = new TypeError('Cannot read properties of undefined (secret prompt, token=sk-private)');
  error.stack = 'TypeError: secret\n at render (https://private.example/assets/index-abc.js:123:45?token=private)\n at /home/private/secrets.json:1:2';
  const row = sanitizeClientDiagnostic({ id, scope: 'message', ...clientErrorDetails(error, '\n at MarkdownMessage (https://private.example/assets/index-abc.js:1:2)'),
    viewport: [390, 844], userId: 'spoof', message: error.message, headers: { authorization: 'secret' }, build: '/assets/index-abc.js?token=private',
    threadId: 'a private prompt', browser: 'iPhone private', platform: 'ios' });
  expect(row?.code).toBe('property_access');expect(row?.frames).toEqual(['/assets/index-abc.js:123:45']);
  expect(row?.components).toEqual(['MarkdownMessage']);
  expect(row?.build).toBeNull();expect(row?.threadId).toBeNull();expect(row?.browser).toBe('other');
  expect(JSON.stringify(row)).not.toMatch(/secret|token|prompt|private|spoof|authorization|example/);
});
it('recognizes production React error numbers without recording the URL arguments', () => {
  expect(clientErrorDetails(new Error('Minified React error #185; https://react.dev/errors/185?args[]=secret')).reactCode).toBe(185);
  expect(sanitizeClientDiagnostic({ id, scope: 'window', frames: Array(100).fill('/assets/app.js:1:2'), viewport: [Infinity, 99999] })?.frames).toHaveLength(12);
  expect(sanitizeClientDiagnostic({ id, scope: 'window', viewport: [Infinity, 99999] })?.viewport).toEqual([0, 10000]);
  expect(sanitizeClientDiagnostic({ id: '../secret', scope: 'message' })).toBeNull();
});
it('persists offline diagnostics across refresh, deduplicates loops, and uploads only sanitized data', async () => {
  vi.resetModules();localStorage.setItem('codex-web-user-id', 'alice');
  const fetcher = vi.fn().mockRejectedValue(new Error('offline'));vi.stubGlobal('fetch', fetcher);
  const { reportClientError } = await import('./clientDiagnostics');
  const error = new Error('private text');
  const first = reportClientError(error, 'message');
  expect(first).toMatch(/^[0-9a-f-]{36}$/);expect(reportClientError(error, 'message')).toBeNull();
  expect(fetcher).toHaveBeenCalledOnce();
  expect(String(fetcher.mock.calls[0][1].body)).not.toContain('private text');
  const saved = JSON.parse(localStorage.getItem('codex-web-client-errors:v1:alice')!);
  expect(saved[0].pending).toBe(true);expect(saved[0].diagnostic.id).toBe(first);
});
it('still reports when browser storage is unavailable and never throws on hostile error objects', async () => {
  vi.resetModules();vi.mocked(localStorage.getItem).mockImplementation(() => { throw new Error('disabled'); });
  vi.mocked(localStorage.setItem).mockImplementation(() => { throw new Error('full'); });
  const fetcher = vi.fn().mockResolvedValue({ ok: true });vi.stubGlobal('fetch', fetcher);
  const { reportClientError } = await import('./clientDiagnostics');
  expect(reportClientError(new Error('value'), 'window')).toMatch(/^[0-9a-f-]{36}$/);
  expect(fetcher).toHaveBeenCalledOnce();
  expect(() => reportClientError({ get message() { throw new Error('getter'); } }, 'message')).not.toThrow();
});
it('records uncaught errors and unhandled rejections and removes its listeners', async () => {
  vi.resetModules();vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
  const { installClientDiagnostics } = await import('./clientDiagnostics');
  localStorage.setItem('codex-web-user-id', 'alice');const remove = installClientDiagnostics();
  window.dispatchEvent(new ErrorEvent('error', { error: new TypeError('secret') }));
  const event = new Event('unhandledrejection');Object.defineProperty(event, 'reason', { value: new RangeError('secret') });
  window.dispatchEvent(event);
  expect(JSON.parse(localStorage.getItem('codex-web-client-errors:v1:alice')!)).toHaveLength(2);
  const removed = vi.spyOn(window, 'removeEventListener');remove();
  expect(removed).toHaveBeenCalledWith('error', expect.any(Function));
  expect(removed).toHaveBeenCalledWith('unhandledrejection', expect.any(Function));
  expect(JSON.parse(localStorage.getItem('codex-web-client-errors:v1:alice')!)).toHaveLength(2);
});
it('does not move an upload acknowledgement into the next signed-in user cache', async () => {
  vi.resetModules();let complete!: (value: { ok: boolean }) => void;
  vi.stubGlobal('fetch', vi.fn(() => new Promise(resolve => { complete = resolve; })));
  localStorage.setItem('codex-web-user-id', 'alice');
  const { reportClientError } = await import('./clientDiagnostics');
  reportClientError(new Error('private'), 'message');
  localStorage.setItem('codex-web-user-id', 'bob');
  complete({ ok: true });await Promise.resolve();await Promise.resolve();
  expect(localStorage.getItem('codex-web-client-errors:v1:bob')).toBeNull();
  expect(JSON.parse(localStorage.getItem('codex-web-client-errors:v1:alice')!)[0].pending).toBe(false);
});
it('classifies browser-generated window reports by message and location, never keeping either text', () => {
  const resize = clientErrorDetails(null, '', { message: 'ResizeObserver loop completed with undelivered notifications.', filename: '', lineno: 0, colno: 0 });
  expect(resize.code).toBe('resize_observer_loop');expect(resize.frames).toEqual([]);
  expect(clientErrorDetails(null, '', { message: 'Script error.', filename: '' }).code).toBe('cross_origin_script');
  expect(clientErrorDetails(null, '', { message: 'Script error.', filename: 'https://pool.example/assets/index-abc.js', lineno: 1, colno: 2 }).code).not.toBe('cross_origin_script');
  const extension = clientErrorDetails(new TypeError('x is undefined'), '', { filename: 'chrome-extension://abcdef/content.js', lineno: 3, colno: 9 });
  expect(extension.code).toBe('extension');expect(extension.frames).toEqual([]);
  const rejected = new Error('private');rejected.stack = 'Error: private\n    at run (moz-extension://1234/inject.js:1:2)';
  expect(clientErrorDetails(rejected).code).toBe('extension');
  expect(clientErrorDetails('plain string thrown').code).toBe('non_error_throw');
  expect(clientErrorDetails(undefined).code).toBe('non_error_throw');
  expect(clientErrorDetails({ type: 'error' }).code).toBe('non_error_throw');
  expect(clientErrorDetails(null, '', { message: 'Uncaught SyntaxError: Unexpected token' }).code).toBe('unknown');
  const located = clientErrorDetails(null, '', { message: 'Uncaught private text', filename: 'https://pool.example/assets/index-abc.js?v=private#x', lineno: 120, colno: 7 });
  expect(located.frames).toEqual(['/assets/index-abc.js:120:7']);
  expect(clientErrorDetails(null, '', { filename: 'https://pool.example/private/secret.js', lineno: 1, colno: 1 }).frames).toEqual([]);
  for (const code of ['resize_observer_loop', 'cross_origin_script', 'extension', 'non_error_throw'] as const) {
    expect(sanitizeClientDiagnostic({ id, scope: 'window', code })?.code).toBe(code);
  }
  expect(JSON.stringify(located)).not.toMatch(/private|example|Uncaught/);
});
it('counts ResizeObserver loop reports locally and uploads only the first of the day', async () => {
  vi.resetModules();localStorage.setItem('codex-web-user-id', 'alice');
  const fetcher = vi.fn().mockResolvedValue({ ok: true });vi.stubGlobal('fetch', fetcher);
  const { installClientDiagnostics } = await import('./clientDiagnostics');
  const remove = installClientDiagnostics();fetcher.mockClear();
  for (let i = 0; i < 5; i++) window.dispatchEvent(new ErrorEvent('error', { message: 'ResizeObserver loop completed with undelivered notifications.' }));
  window.dispatchEvent(new ErrorEvent('error', { message: 'Uncaught private', filename: `${location.origin}/assets/index-abc.js`, lineno: 9, colno: 4 }));
  remove();
  const uploads = fetcher.mock.calls.filter(call => call[0] === '/api/client-diagnostics').map(call => JSON.parse(String(call[1].body)));
  expect(uploads.map(row => row.code)).toEqual(['resize_observer_loop', 'unknown']);
  expect(uploads[1].frames).toEqual(['/assets/index-abc.js:9:4']);
  const noise = JSON.parse(localStorage.getItem('codex-web-client-noise:v1')!);
  expect(noise.counts.resize_observer_loop).toBe(5);expect(noise.day).toBe(new Date().toISOString().slice(0, 10));
});
