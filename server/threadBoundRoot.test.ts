import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it, vi } from "vitest";

const base = await fs.mkdtemp(path.join(os.tmpdir(), "bound-root-"));
afterAll(() => fs.rm(base, { recursive: true, force: true }));

it("looks in the bound account first when a failover left copies under several accounts", async () => {
  const id = "00000000-1111-4222-8333-444444444444";
  const a = path.join(base, "account-a", "sessions"), b = path.join(base, "account-b", "sessions");
  for (const [root, name] of [[a, `rollout-2026-12-07T10-02-19-${id}.jsonl`], [b, `rollout-2026-12-07T02-28-25-753Z-3680504-${id}.jsonl`]] as const) {
    const directory = path.join(root, "2026", "12", "07");
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, name), `${JSON.stringify({ type: "session_meta", payload: { id } })}\n`);
  }
  vi.stubEnv("CODEX_WEB_CODEX_SESSION_ROOTS", [a, b].join(path.delimiter));
  vi.resetModules();
  const lookup = await import("./threadFallback.js");
  try {
    // Configured order alone finds account A's (stale) copy first.
    expect((await lookup.findThreadJsonlPathById(id))?.startsWith(a)).toBe(true);
    lookup.setBoundSessionsRootResolver((threadId) => (threadId === id ? b : null));
    expect((await lookup.findThreadJsonlPathById(id))?.startsWith(b)).toBe(true);
    // An explicit account directory still wins over the binding.
    expect((await lookup.findThreadJsonlPathById(id, a))?.startsWith(a)).toBe(true);
    // A binding outside the configured roots is ignored.
    lookup.setBoundSessionsRootResolver(() => path.join(base, "elsewhere", "sessions"));
    expect((await lookup.findThreadJsonlPathById(id))?.startsWith(a)).toBe(true);
  } finally {
    lookup.setBoundSessionsRootResolver(null);
    vi.unstubAllEnvs();
  }
});
