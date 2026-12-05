import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { accountAppServerArgs, modelInstructionsOverride } from "./accountPoolBridge.js";

describe("model instructions override", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "instructions-"));
  const file = path.join(dir, "instructions.md");
  fs.writeFileSync(file, "You are Codex.");
  it("is off unless an absolute, readable, bounded file is configured", () => {
    expect(modelInstructionsOverride({})).toBeNull();
    expect(modelInstructionsOverride({ CODEX_WEB_MODEL_INSTRUCTIONS_FILE: "relative.md" })).toBeNull();
    expect(modelInstructionsOverride({ CODEX_WEB_MODEL_INSTRUCTIONS_FILE: path.join(dir, "missing.md") })).toBeNull();
    expect(modelInstructionsOverride({ CODEX_WEB_MODEL_INSTRUCTIONS_FILE: file })).toBe(file);
  });
  it("adds model_instructions_file only for ChatGPT account runtimes", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "home-"));
    const env = { CODEX_WEB_MODEL_INSTRUCTIONS_FILE: file };
    expect(accountAppServerArgs(home, "codex-account", env)).toContain(`model_instructions_file=${JSON.stringify(file)}`);
    expect(accountAppServerArgs(home, "api-provider", env).join(" ")).not.toContain("model_instructions_file");
    expect(accountAppServerArgs(home, "codex-account", {}).join(" ")).not.toContain("model_instructions_file");
  });
});
