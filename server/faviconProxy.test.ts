import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { configureFaviconProxyForTests, normalizeFaviconDomain, siteFavicon } from "./faviconProxy.js";

const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24)]);
let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "favicons-")); });
afterEach(() => { configureFaviconProxyForTests({ cacheRoot: null }); fs.rmSync(dir, { recursive: true, force: true }); });

it("accepts public domain names only", () => {
  expect(normalizeFaviconDomain("WWW.ArXiv.org")).toBe("arxiv.org");
  expect(normalizeFaviconDomain("developer.nvidia.com")).toBe("developer.nvidia.com");
  for (const bad of ["127.0.0.1", "localhost", "a..b.com", "-x.com", "evil.com/../x", "10.0.0.143", "x"]) expect(normalizeFaviconDomain(bad)).toBeNull();
});

it("returns a raster icon from the icon service and serves it from cache afterwards", async () => {
  const fetch = vi.fn(async (url: string) => new Response(png, { status: 200, headers: { "content-type": "image/png" } }));
  configureFaviconProxyForTests({ cacheRoot: dir, fetch });
  const icon = await siteFavicon("arxiv.org");
  expect(icon?.type).toBe("image/png");
  expect(fetch.mock.calls[0][0]).toBe("https://icons.duckduckgo.com/ip3/arxiv.org.ico");
  expect((await siteFavicon("www.arxiv.org"))?.body.equals(png)).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("never serves SVG or HTML even when the upstream calls it an image", async () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const fetch = vi.fn(async () => new Response(svg, { status: 200, headers: { "content-type": "image/png" } }));
  configureFaviconProxyForTests({ cacheRoot: dir, fetch });
  expect(await siteFavicon("example.com")).toBeNull();
  // The miss is cached: no second round of upstream requests.
  expect(await siteFavicon("example.com")).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("falls back to the second icon service", async () => {
  const fetch = vi.fn(async (url: string) => url.includes("duckduckgo") ? new Response("", { status: 404 }) : new Response(png, { status: 200 }));
  configureFaviconProxyForTests({ cacheRoot: dir, fetch });
  expect((await siteFavicon("galbot.com"))?.type).toBe("image/png");
  expect(fetch.mock.calls[1][0]).toContain("google.com/s2/favicons?domain=galbot.com");
});
