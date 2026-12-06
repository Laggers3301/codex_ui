// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => { vi.unstubAllGlobals(); });

it("reports the open conversation set by the shell, not the address bar", async () => {
  vi.resetModules();
  const fetcher = vi.fn().mockResolvedValue({ ok: true });
  vi.stubGlobal("fetch", fetcher);
  const { reportClientError, setDiagnosticsThread } = await import("./clientDiagnostics");
  setDiagnosticsThread("11111111-1111-4111-8111-111111111111");
  expect(reportClientError(new Error("x"), "panel")).toMatch(/^[0-9a-f-]{36}$/);
  const body = JSON.parse(String(fetcher.mock.calls[0]![1].body));
  expect(body.threadId).toBe("11111111-1111-4111-8111-111111111111");
  expect(body.scope).toBe("panel");
});
