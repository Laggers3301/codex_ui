// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAccountPoolFollowUp } from "./accountPoolFollowUp";

afterEach(() => { document.body.innerHTML = ""; vi.unstubAllGlobals(); vi.useRealTimers(); });

async function render(node: React.ReactNode) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(node));
  return { host, root };
}

describe("account-pool follow-up read (G)", () => {
  function Probe({ refreshing, version, read }: { refreshing: boolean; version: string; read: () => void }) {
    useAccountPoolFollowUp(refreshing, version, read, 1500, 3);
    return null;
  }

  it("reads again while the server is refreshing, once per snapshot and bounded", async () => {
    vi.useFakeTimers();
    const read = vi.fn();
    const { root } = await render(<Probe refreshing version="1" read={read} />);
    try {
      await act(async () => { vi.advanceTimersByTime(1500); });
      expect(read).toHaveBeenCalledTimes(1);
      for (const version of ["2", "3", "4", "5"]) {
        await act(async () => root.render(<Probe refreshing version={version} read={read} />));
        await act(async () => { vi.advanceTimersByTime(1500); });
      }
      expect(read).toHaveBeenCalledTimes(3);
      await act(async () => root.render(<Probe refreshing={false} version="6" read={read} />));
      await act(async () => { vi.advanceTimersByTime(5000); });
      expect(read).toHaveBeenCalledTimes(3);
    } finally { await act(async () => root.unmount()); }
  });
});
