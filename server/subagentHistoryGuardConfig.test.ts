import path from "node:path";
import { expect, it } from "vitest";
import { withSubagentHistoryGuard, withoutNullConfig } from "./subagentHistoryGuard.js";
import { guardCommand, guardMatcher } from "../scripts/install-subagent-history-guard.mjs";
import type { CodexBridge } from "./codexBridge.js";

const home = path.join(path.sep, "pool", "account-a");
const bridge = {
  request: async () => ({ data: [{ hooks: [{
    eventName: "PreToolUse", matcher: guardMatcher, command: guardCommand, async: false,
    sourcePath: path.join(home, "hooks.json"), key: "guard", currentHash: "hash"
  }] }] })
} as unknown as CodexBridge;

it("leaves null context settings out of a resume built from the turn template", async () => {
  // The stored turn/start template keeps null for "use the default"; on thread/resume a null
  // became "" and the runtime refused the whole configuration during capacity failover.
  const params = await withSubagentHistoryGuard(bridge, home, {
    threadId: "t", cwd: "/work",
    config: { model_context_window: null, model_auto_compact_token_limit: null, model_auto_compact_token_limit_scope: "total", mcp_servers: { browser: { url: "x", note: null } } }
  });
  expect(params).toEqual({
    threadId: "t", cwd: "/work",
    config: {
      model_auto_compact_token_limit_scope: "total",
      mcp_servers: { browser: { url: "x" } },
      "features.hooks": true,
      "hooks.state": { guard: { trusted_hash: "hash", enabled: true } }
    }
  });
});

it("keeps real values, including zero, false and arrays", () => {
  expect(withoutNullConfig({ model_context_window: 372000, a: 0, b: false, c: "", d: [null, 1], e: undefined }))
    .toEqual({ model_context_window: 372000, a: 0, b: false, c: "", d: [null, 1] });
});
