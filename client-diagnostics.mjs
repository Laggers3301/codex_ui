import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { sanitizeClientDiagnostic } from './shared/clientDiagnostics.ts';

function identity(request, upstreamHost, upstreamPort) {
  return new Promise(resolve => {
    const headers = {};
    for (const key of ['cookie', 'authorization']) if (request.headers[key]) headers[key] = request.headers[key];
    const upstream = http.get({ host: upstreamHost, port: upstreamPort, path: '/api/auth/me', headers, timeout: 2000 }, response => {
      let body = '';
      response.on('data', chunk => { body += chunk; if (body.length > 4096) upstream.destroy(); });
      response.on('end', () => {
        try {
          const user = JSON.parse(body)?.data?.username;
          resolve(response.statusCode === 200 && typeof user === 'string' && /^[A-Za-z0-9_.-]{1,80}$/.test(user) ? user : null);
        } catch { resolve(null); }
      });
      response.on('error', () => resolve(null));
    });
    upstream.on('timeout', () => upstream.destroy());
    upstream.on('error', () => resolve(null));
  });
}

export function appendClientDiagnostic(file, userId, input, maxBytes = 2 * 1024 * 1024) {
  const diagnostic = sanitizeClientDiagnostic(input);
  if (!diagnostic || !/^[A-Za-z0-9_.-]{1,80}$/.test(userId)) throw new Error('Invalid diagnostic');
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(directory, 0o700);
  if (fs.existsSync(file) && fs.lstatSync(file).size >= maxBytes) {
    if (fs.lstatSync(file).isSymbolicLink()) throw new Error('Invalid log file');
    fs.renameSync(file, `${file}.1`);
  }
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW, 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, JSON.stringify({ time: new Date().toISOString(), userId, ...diagnostic }) + '\n');
  } finally { fs.closeSync(fd); }
}

/** Authenticate through the existing backend, never trust a client user ID. */
export function createClientDiagnosticsHandler({ upstreamHost, upstreamPort, file }) {
  const limits = new Map();
  return async (request, response) => {
    const reply = (status, body) => {
      response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store', 'Vary': 'Cookie, Authorization', ...(status === 405 ? { Allow: 'POST' } : {}) });
      response.end(body ? JSON.stringify(body) : undefined);
    };
    try {
      if (request.method !== 'POST') return reply(405);
      if (request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') return reply(415);
      try {
        if (request.headers['sec-fetch-site'] === 'cross-site' || request.headers.origin && new URL(request.headers.origin).host !== request.headers.host) return reply(403);
      } catch { return reply(403); }
      const userId = await identity(request, upstreamHost, upstreamPort);
      if (!userId) return reply(401);
      const now = Date.now();
      for (const [key, value] of limits) if (now - value.since >= 60000) limits.delete(key);
      const limit = limits.get(userId) ?? { since: now, count: 0 };
      if (limit.count >= 12) return reply(429);
      limit.count++;
      limits.set(userId, limit);
      if (Number(request.headers['content-length'] ?? 0) > 16384) return reply(413);
      let body = '';
      for await (const chunk of request) {
        body += chunk;
        if (Buffer.byteLength(body) > 16384) return reply(413);
      }
      let diagnostic;
      try { diagnostic = sanitizeClientDiagnostic(JSON.parse(body)); } catch { return reply(400); }
      if (!diagnostic) return reply(400);
      appendClientDiagnostic(file, userId, diagnostic);
      return reply(204);
    } catch { if (!response.headersSent && !response.destroyed) reply(503); }
  };
}
