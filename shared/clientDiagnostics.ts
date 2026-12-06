/** Allowlist only: no raw messages, prompts, URLs, headers or error objects. */
export const clientErrorCodes = [
  'unknown', 'react', 'update_depth', 'hooks_order', 'invalid_child',
  'property_access', 'stack_overflow', 'chunk_load', 'resource_load', 'dialog_state',
  'resize_observer_loop', 'cross_origin_script', 'extension', 'non_error_throw'
] as const;
export type ClientErrorScope = 'application' | 'message' | 'turn' | 'panel' | 'window' | 'unhandled-rejection';
export interface ClientDiagnostic {
  version: 1; id: string; scope: ClientErrorScope; code: typeof clientErrorCodes[number];
  errorName: string; reactCode: number | null; frames: string[]; components: string[];
  build: string | null; threadId: string | null;
  browser: string; platform: string; viewport: [number, number];
}
const scopes = ['application', 'message', 'turn', 'panel', 'window', 'unhandled-rejection'];
const names = ['Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'DOMException'];
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const asset = /^\/assets\/[A-Za-z0-9_.-]{1,150}\.m?js$/;
const frame = /^\/assets\/[A-Za-z0-9_.-]{1,150}\.m?js:\d{1,9}:\d{1,9}$/;
const dimension = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(10000, Math.round(value))) : 0;
export function sanitizeClientDiagnostic(value: unknown): ClientDiagnostic | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  if (!uuid(row.id) || !scopes.includes(String(row.scope))) return null;
  const strings = (input: unknown, valid: RegExp, max: number) => Array.isArray(input)
    ? input.filter((item): item is string => typeof item === 'string' && valid.test(item)).slice(0, max) : [];
  return {
    version: 1, id: row.id, scope: row.scope as ClientErrorScope,
    code: clientErrorCodes.includes(row.code as never) ? row.code as ClientDiagnostic['code'] : 'unknown',
    errorName: names.includes(String(row.errorName)) ? String(row.errorName) : 'Error',
    reactCode: Number.isInteger(row.reactCode) && Number(row.reactCode) > 0 && Number(row.reactCode) < 10000 ? Number(row.reactCode) : null,
    frames: strings(row.frames, frame, 12), components: strings(row.components, /^[A-Za-z_$][\w$]{0,63}$/, 12),
    build: typeof row.build === 'string' && asset.test(row.build) ? row.build : null,
    threadId: uuid(row.threadId) ? row.threadId : null,
    browser: ['safari', 'chromium', 'firefox', 'other'].includes(String(row.browser)) ? String(row.browser) : 'other',
    platform: ['ios', 'android', 'desktop', 'other'].includes(String(row.platform)) ? String(row.platform) : 'other',
    viewport: Array.isArray(row.viewport) ? [dimension(row.viewport[0]), dimension(row.viewport[1])] : [0, 0]
  };
}

/** Where a window `error` event says it was raised; ErrorEvent leaves `error` null for browser-generated reports. */
export interface ClientErrorOrigin { message?: string; filename?: string; lineno?: number; colno?: number }
const extensionScheme = /^(?:chrome|moz|safari-web)-extension:/i;
const extensionInStack = /(?:chrome|moz|safari-web)-extension:\/\//i;
const assetFrames = (stack: string) => [...stack.matchAll(/\/assets\/[A-Za-z0-9_.-]{1,150}\.m?js:\d{1,9}:\d{1,9}/g)].map(match => match[0]);
/** `https://host/assets/index-abc.js` + line/column -> `/assets/index-abc.js:L:C`; anything else (extensions, inline, other paths) -> null. */
function originFrame(origin: ClientErrorOrigin): string | null {
  const file = /^(?:https?:\/\/[^/?#]+)?(\/assets\/[A-Za-z0-9_.-]{1,150}\.m?js)(?:[?#]|$)/.exec(String(origin.filename ?? '').slice(0, 2000))?.[1];
  const line = Number(origin.lineno), column = Number(origin.colno);
  return file && Number.isInteger(line) && line > 0 && line < 1e9 && Number.isInteger(column) && column >= 0 && column < 1e9 ? `${file}:${line}:${column}` : null;
}

/** Derive a fixed category, never retain the text that triggered the error. */
export function clientErrorDetails(error: unknown, componentStack = '', origin: ClientErrorOrigin = {}) {
  const object = error && typeof error === 'object' ? error as Record<string, unknown> : {};
  const errorLike = typeof object.message === 'string' || typeof object.stack === 'string';
  const message = String(object.message ?? (typeof error === 'string' ? error : origin.message ?? '')).slice(0, 4000);
  const stack = typeof object.stack === 'string' ? object.stack.slice(0, 12000) : '';
  const filename = String(origin.filename ?? '').slice(0, 2000);
  const reactCode = message.match(/(?:Minified React error #|react\.dev\/errors\/)(\d+)/)?.[1];
  const ownFrames = assetFrames(stack);
  const code: ClientDiagnostic['code'] = reactCode ? 'react'
    : /Maximum update depth/i.test(message) ? 'update_depth'
    : /Rendered (?:more|fewer) hooks|change in the order of Hooks/i.test(message) ? 'hooks_order'
    : /Objects are not valid as a React child/i.test(message) ? 'invalid_child'
    : /Cannot (?:read|set) propert|undefined is not an object|null is not an object/i.test(message) ? 'property_access'
    : /call stack|too much recursion/i.test(message) ? 'stack_overflow'
    : /dynamically imported module|Loading chunk|Importing a module script failed/i.test(message) ? 'chunk_load'
    : /showModal|InvalidStateError/i.test(message) ? 'dialog_state'
    // Benign: the browser reports an observer that resized during its own notification.
    : /^(?:Uncaught )?ResizeObserver loop/i.test(message) ? 'resize_observer_loop'
    : extensionScheme.test(filename) || (!ownFrames.length && extensionInStack.test(stack)) ? 'extension'
    // A cross-origin script's error is masked to this text with no location.
    : /^(?:Uncaught )?Script error\.?$/i.test(message.trim()) && !filename ? 'cross_origin_script'
    // `throw 'text'`, `Promise.reject()`, rejecting with an Event or a plain object.
    : !errorLike && !(error === null || error === undefined ? origin.message : '') ? 'non_error_throw' : 'unknown';
  const located = originFrame(origin);
  return {
    code, reactCode: reactCode ? Number(reactCode) : null,
    errorName: names.includes(String(object.name)) ? String(object.name) : 'Error',
    frames: (located && !ownFrames.includes(located) ? [located, ...ownFrames] : ownFrames).slice(0, 12),
    components: [...componentStack.slice(0, 8000).matchAll(/^\s+at ([A-Za-z_$][\w$]{0,63})(?:\s|\()/gm)].map(match => match[1]).slice(0, 12)
  };
}
