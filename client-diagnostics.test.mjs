import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createClientDiagnosticsHandler, appendClientDiagnostic } from './client-diagnostics.mjs';

const id = '12345678-1234-1234-1234-123456789abc';
const diagnostic = { id, scope: 'message', code: 'property_access', errorName: 'TypeError',
  frames: ['/assets/index-abc.js:10:20', '/home/private/key:1:2'], browser: 'safari', platform: 'ios', viewport: [390, 844],
  message: 'secret prompt token=private', token: 'private', userId: 'bob', url: 'https://private.example?token=secret' };
async function fixture(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'client-diagnostics-'));
  const file = path.join(root, 'private', 'events.jsonl');
  const upstream = http.createServer((request, response) => {
    const user = request.headers.cookie === 'session=alice' ? 'alice' : request.headers.cookie === 'session=bob' ? 'bob' : null;
    response.writeHead(user ? 200 : 401, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ data: { username: user } }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const handler = createClientDiagnosticsHandler({ upstreamHost: '127.0.0.1', upstreamPort: upstream.address().port, file });
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = (body = diagnostic, headers = {}, method = 'POST') => fetch(base + '/api/client-diagnostics', {
    method, headers: { 'content-type': 'application/json', cookie: 'session=alice', ...headers },
    ...(method === 'POST' ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {})
  });
  try { await run({ root, file, base, send }); }
  finally {
    server.closeAllConnections();await new Promise(resolve => server.close(resolve));
    upstream.closeAllConnections();await new Promise(resolve => upstream.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
}
test('requires real upstream authentication, ignores forged user identity, and rejects cross-site writes', () => fixture(async ({ send, file, base }) => {
  assert.equal((await send(diagnostic, { cookie: '' })).status, 401);
  assert.equal((await send(diagnostic, { cookie: 'fake', 'x-codex-web-user-id': 'alice' })).status, 401);
  assert.equal((await send(diagnostic, { origin: 'https://other.example' })).status, 403);
  assert.equal((await send(diagnostic, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await send(diagnostic, { origin: base, 'x-codex-web-user-id': 'bob' })).status, 204);
  const row = JSON.parse((await readFile(file, 'utf8')).trim());
  assert.equal(row.userId, 'alice');assert.equal(row.code, 'property_access');
  assert.deepEqual(row.frames, ['/assets/index-abc.js:10:20']);
  assert.doesNotMatch(JSON.stringify(row), /private|token|prompt|example|bob/);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(path.dirname(file))).mode & 0o777, 0o700);
}));
test('enforces method, content type, bounded payload and valid schema', () => fixture(async ({ send }) => {
  assert.equal((await send(diagnostic, {}, 'GET')).status, 405);
  assert.equal((await send(diagnostic, { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await send('x'.repeat(17000))).status, 413);
  assert.equal((await send('{invalid')).status, 400);
  assert.equal((await send({ id: 'bad', scope: 'message' })).status, 400);
  assert.equal((await send(diagnostic)).status, 204);
}));
test('caps reporting per authenticated user without blocking other users', () => fixture(async ({ send }) => {
  for (let i = 0; i < 12; i++) assert.equal((await send(diagnostic)).status, 204);
  assert.equal((await send(diagnostic)).status, 429);
  assert.equal((await send(diagnostic, { cookie: 'session=bob' })).status, 204);
}));
test('accepts the window-report categories and still drops unknown ones', () => fixture(async ({ send, file }) => {
  const codes = ['resize_observer_loop', 'cross_origin_script', 'extension', 'non_error_throw', 'made_up_code'];
  for (const code of codes) assert.equal((await send({ ...diagnostic, code })).status, 204);
  const rows = (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows.map(row => row.code), ['resize_observer_loop', 'cross_origin_script', 'extension', 'non_error_throw', 'unknown']);
}));
test('rotates only the bounded diagnostic log, retaining the previous segment', () => fixture(async ({ file }) => {
  appendClientDiagnostic(file, 'alice', diagnostic, 1);
  appendClientDiagnostic(file, 'alice', diagnostic, 1);
  assert.equal(JSON.parse((await readFile(file, 'utf8')).trim()).id, id);
  assert.equal(JSON.parse((await readFile(file + '.1', 'utf8')).trim()).id, id);
  assert.equal((await stat(file + '.1')).mode & 0o777, 0o600);
}));
