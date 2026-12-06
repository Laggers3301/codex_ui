import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { serverConfig } from "./config.js";

/**
 * Site icons for citation chips. The server asks a fixed public icon service for
 * a domain's icon (never the site itself, so a user-supplied name cannot point
 * the server at an internal address), keeps it in a small disk cache, and only
 * ever returns raster images: an SVG served from this origin could run script.
 */

const domainPattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const maxBytes = 96 * 1024;
const okTtlMs = 14 * 24 * 3600_000;
const missTtlMs = 24 * 3600_000;
const inflight = new Map<string, Promise<Favicon | null>>();
let cacheRootOverride: string | null = null;
type Fetcher = (url: string, init: RequestInit) => Promise<Response>;
let fetcher: Fetcher = (url, init) => fetch(url, init);

export interface Favicon { type: string; body: Buffer }

export function normalizeFaviconDomain(value: string): string | null {
  const domain = value.trim().toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
  return domainPattern.test(domain) ? domain : null;
}

/** Tests: a temporary cache directory and a fake network. */
export function configureFaviconProxyForTests(options: { cacheRoot: string | null; fetch?: Fetcher }): void {
  cacheRootOverride = options.cacheRoot;
  fetcher = options.fetch ?? ((url, init) => fetch(url, init));
  inflight.clear();
}

function cacheFiles(domain: string) {
  const root = cacheRootOverride ?? path.join(serverConfig.dataDir, "favicons");
  const key = createHash("sha256").update(domain).digest("hex").slice(0, 32);
  return { root, body: path.join(root, `${key}.bin`), meta: path.join(root, `${key}.json`) };
}

/** Decide the type from the bytes, never from the upstream header. */
function sniffType(body: Buffer): string | null {
  if (body.length >= 8 && body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (body.length >= 4 && body.readUInt32BE(0) === 0x00000100) return "image/x-icon";
  if (body.length >= 6 && /^GIF8[79]a$/.test(body.subarray(0, 6).toString("latin1"))) return "image/gif";
  if (body.length >= 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) return "image/jpeg";
  if (body.length >= 12 && body.subarray(0, 4).toString("latin1") === "RIFF" && body.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

async function download(domain: string): Promise<Favicon | null> {
  const sources = [
    `https://icons.duckduckgo.com/ip3/${domain}.ico`,
    `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=64`,
  ];
  for (const source of sources) {
    try {
      const response = await fetcher(source, { redirect: "follow", signal: AbortSignal.timeout(6000), headers: { accept: "image/*" } });
      if (!response.ok) continue;
      const length = Number(response.headers.get("content-length") ?? 0);
      if (length > maxBytes) continue;
      const body = Buffer.from(await response.arrayBuffer());
      if (!body.length || body.length > maxBytes) continue;
      const type = sniffType(body);
      if (type) return { type, body };
    } catch {
      // Try the next source; a missing icon is not an error for the caller.
    }
  }
  return null;
}

/** The cached or freshly fetched icon of a domain, or null when it has none. */
export async function siteFavicon(domainInput: string): Promise<Favicon | null> {
  const domain = normalizeFaviconDomain(domainInput);
  if (!domain) return null;
  const files = cacheFiles(domain);
  try {
    const meta = JSON.parse(await fs.readFile(files.meta, "utf8")) as { type?: string | null; at?: number };
    const age = Date.now() - Number(meta.at ?? 0);
    if (meta.type && age < okTtlMs) return { type: meta.type, body: await fs.readFile(files.body) };
    if (!meta.type && age < missTtlMs) return null;
  } catch {
    // Not cached yet.
  }
  const running = inflight.get(domain);
  if (running) return running;
  const job = (async () => {
    const icon = await download(domain);
    await fs.mkdir(files.root, { recursive: true });
    if (icon) await fs.writeFile(files.body, icon.body);
    await fs.writeFile(files.meta, JSON.stringify({ type: icon?.type ?? null, at: Date.now() }));
    return icon;
  })().finally(() => inflight.delete(domain));
  inflight.set(domain, job);
  return job;
}
