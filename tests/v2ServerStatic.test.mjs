import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const serverScript = fileURLToPath(new URL("../v2-server.mjs", import.meta.url));
let dist, child, base, startupLog = "";

before(async () => {
  dist = fs.mkdtempSync(path.join(os.tmpdir(), "v2-static-"));
  fs.mkdirSync(path.join(dist, "assets"));
  fs.mkdirSync(path.join(dist, "fonts"));
  fs.mkdirSync(path.join(dist, "vendor", "superdoc-1.30.0"), { recursive: true });
  fs.writeFileSync(path.join(dist, "index.html"), "<!doctype html><title>t</title>");
  fs.writeFileSync(path.join(dist, "sw.js"), "self.addEventListener('push', () => {});");
  fs.writeFileSync(path.join(dist, "assets", "index-Ab12Cd34.js"), `export const value = ${JSON.stringify("x".repeat(4000))};`);
  fs.writeFileSync(path.join(dist, "fonts", "NotoSansSC-VF-ui.woff2"), Buffer.alloc(4096, 1));
  fs.writeFileSync(path.join(dist, "vendor", "superdoc-1.30.0", "superdoc.js"), "export {};");
  // Static files never reach the upstream; an unused port is enough. Loopback requests skip the cookie check.
  child = spawn(process.execPath, [serverScript], { env: { ...process.env, CODEX_V2_PORT: "0", CODEX_V2_UPSTREAM_PORT: "9", CODEX_V2_DIST_DIR: dist }, stdio: ["ignore", "pipe", "inherit"] });
  base = await new Promise((resolve, reject) => {
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; const match = output.match(/listening on http:\/\/[^:]+:(\d+).*\n/); if (match) { startupLog = match[0]; resolve(`http://127.0.0.1:${match[1]}`); } });
    child.on("exit", (code) => reject(new Error(`v2-server exited ${code}`)));
  });
});

after(() => { child?.kill(); fs.rmSync(dist, { recursive: true, force: true }); });

test("gives slow mobile uploads 30 minutes instead of Node's 300 s default", () => {
  assert.match(startupLog, /\(request timeout 1800 s\)/);
});

test("hashed assets stay immutable; html and the service worker stay uncached", async () => {
  const asset = await fetch(`${base}/assets/index-Ab12Cd34.js`, { headers: { "accept-encoding": "br" } });
  assert.equal(asset.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal(asset.headers.get("content-encoding"), "br");
  assert.match(asset.headers.get("etag") ?? "", /^W\/".+"$/);
  await asset.arrayBuffer();
  const vendor = await fetch(`${base}/vendor/superdoc-1.30.0/superdoc.js`);
  assert.equal(vendor.headers.get("cache-control"), "public, max-age=31536000, immutable");
  for (const file of ["/", "/index.html", "/sw.js"]) {
    const response = await fetch(`${base}${file}`);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("etag"), null);
    await response.arrayBuffer();
  }
});

test("unhashed public files revalidate: a changed font arrives, an unchanged one costs a 304", async () => {
  const url = `${base}/fonts/NotoSansSC-VF-ui.woff2`;
  const first = await fetch(url);
  // Was "public, max-age=31536000, immutable": a replaced font was never fetched again.
  assert.equal(first.headers.get("cache-control"), "public, max-age=86400");
  const etag = first.headers.get("etag");
  assert.ok(etag);
  assert.equal((await first.arrayBuffer()).byteLength, 4096);

  const revalidated = await fetch(url, { headers: { "if-none-match": etag } });
  assert.equal(revalidated.status, 304);
  assert.equal((await revalidated.arrayBuffer()).byteLength, 0);

  // A publish rewrites mtimes without changing content: still a 304.
  const font = path.join(dist, "fonts", "NotoSansSC-VF-ui.woff2");
  fs.utimesSync(font, new Date(), new Date(Date.now() + 5_000));
  assert.equal((await fetch(url, { headers: { "if-none-match": etag } })).status, 304);

  // New content under the same URL: a full response with a new validator.
  fs.writeFileSync(font, Buffer.alloc(5000, 2));
  fs.utimesSync(font, new Date(), new Date(Date.now() + 10_000));
  const changed = await fetch(url, { headers: { "if-none-match": etag } });
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.get("etag"), etag);
  assert.equal((await changed.arrayBuffer()).byteLength, 5000);
});
