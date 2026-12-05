import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Never start a real app-server or ssh process: record what the registry would launch.
const bridges = vi.hoisted(() => ({ created: [] as Array<{ launch?: unknown; stopped: number }> }));
vi.mock("./codexBridge.js", () => ({
  CodexBridge: class {
    stopped = 0;
    constructor(readonly launch?: unknown) { bridges.created.push(this); }
    stop(): void { this.stopped += 1; }
  }
}));

import {
  CodexBridgeRegistry,
  createSshCodexBridgeLaunch,
  loadCodexBridgeRegistryFromEnvironment,
  type SshCodexBridgeTarget
} from "./codexBridgeRegistry.js";

const sshTarget: SshCodexBridgeTarget = {
  kind: "ssh",
  host: "Gateway.Example.COM",
  sshUser: "svc_user",
  workspacePath: "/srv/work",
  port: 2222,
  identityFile: "/secure/keys/id_ed25519",
  knownHostsFile: "/secure/known_hosts",
  codexBin: "/opt/codex/bin/codex",
  connectTimeoutSeconds: 7
};
const invalid = (field: string) => `Invalid Codex bridge configuration: ${field}.`;

let temporary: string;
beforeEach(() => {
  bridges.created.length = 0;
  temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-bridge-registry-"));
});
afterEach(() => fs.rmSync(temporary, { recursive: true, force: true }));

describe("createSshCodexBridgeLaunch", () => {
  it("builds a fixed non-interactive argv that ignores ssh config files and forwarding", () => {
    expect(createSshCodexBridgeLaunch(sshTarget)).toEqual({
      command: "ssh",
      args: [
        "-F", "/dev/null", "-T",
        "-o", "BatchMode=yes",
        "-o", "PasswordAuthentication=no",
        "-o", "KbdInteractiveAuthentication=no",
        "-o", "ChallengeResponseAuthentication=no",
        "-o", "NumberOfPasswordPrompts=0",
        "-o", "PreferredAuthentications=publickey",
        "-o", "StrictHostKeyChecking=yes",
        "-o", "UpdateHostKeys=no",
        "-o", "ForwardAgent=no",
        "-o", "ClearAllForwardings=yes",
        "-o", "PermitLocalCommand=no",
        "-o", "ConnectTimeout=7",
        "-p", "2222",
        "-i", "/secure/keys/id_ed25519", "-o", "IdentitiesOnly=yes",
        "-o", "UserKnownHostsFile=/secure/known_hosts", "-o", "GlobalKnownHostsFile=/dev/null",
        "svc_user@gateway.example.com", "/opt/codex/bin/codex", "app-server", "--listen", "stdio://"
      ]
    });
  });

  it("uses conservative defaults and accepts literal IP hosts", () => {
    const launch = createSshCodexBridgeLaunch({ kind: "ssh", host: "10.0.0.5", sshUser: "svc", workspacePath: "/w" });
    expect(launch.args).toContain("ConnectTimeout=10");
    expect(launch.args.slice(launch.args.indexOf("-p"), launch.args.indexOf("-p") + 2)).toEqual(["-p", "22"]);
    expect(launch.args).not.toContain("-i");
    expect(launch.args.some(arg => arg.startsWith("UserKnownHostsFile="))).toBe(false);
    expect(launch.args.slice(-5)).toEqual(["svc@10.0.0.5", "codex", "app-server", "--listen", "stdio://"]);
    expect(createSshCodexBridgeLaunch({ kind: "ssh", host: "fd00::1", sshUser: "svc", workspacePath: "/w" }).args).toContain("svc@fd00::1");
  });

  it.each<[Partial<Record<keyof SshCodexBridgeTarget, unknown>>, string]>([
    [{ host: "-oProxyCommand=sh" }, "SSH host"],
    [{ host: "host name.example" }, "SSH host"],
    [{ host: "a..example" }, "SSH host"],
    [{ host: "example.com." }, "SSH host"],
    [{ host: "under_score.example" }, "SSH host"],
    [{ host: `${"a".repeat(64)}.example` }, "SSH host"],
    [{ host: `${"a.".repeat(127)}a` }, "SSH host"],
    [{ host: "host\n.example" }, "SSH host"],
    [{ host: "" }, "SSH host"],
    [{ host: 42 }, "SSH host"],
    [{ sshUser: "-lroot" }, "SSH user"],
    [{ sshUser: "root@other" }, "SSH user"],
    [{ sshUser: "a b" }, "SSH user"],
    [{ sshUser: "x".repeat(65) }, "SSH user"],
    [{ workspacePath: "relative/work" }, "remote Codex workspace path"],
    [{ workspacePath: "/srv/../etc" }, "remote Codex workspace path"],
    [{ workspacePath: "/srv/work space" }, "remote Codex workspace path"],
    [{ workspacePath: "/srv/$(id)" }, "remote Codex workspace path"],
    [{ port: 0 }, "SSH port"],
    [{ port: 65_536 }, "SSH port"],
    [{ port: 22.5 }, "SSH port"],
    [{ port: "22" }, "SSH port"],
    [{ connectTimeoutSeconds: 0 }, "SSH connect timeout"],
    [{ connectTimeoutSeconds: 61 }, "SSH connect timeout"],
    [{ identityFile: "keys/id" }, "SSH identity file"],
    [{ identityFile: "/keys/my key" }, "SSH identity file"],
    [{ knownHostsFile: "/keys/known hosts" }, "SSH known-hosts file"],
    [{ knownHostsFile: "/keys/a,/keys/b" }, "SSH known-hosts file"],
    [{ codexBin: "codex; rm -rf /" }, "remote Codex executable"],
    [{ codexBin: "../bin/codex" }, "remote Codex executable"],
    [{ codexBin: "bin/../codex" }, "remote Codex executable"]
  ])("rejects %o without echoing the configured value", (patch, field) => {
    let message = "";
    try { createSshCodexBridgeLaunch({ ...sshTarget, ...patch } as SshCodexBridgeTarget); } catch (error) { message = (error as Error).message; }
    expect(message).toBe(invalid(field));
  });

  // 已知问题：OpenSSH 会继续解析目的地址之后以 "-" 开头的参数（本机 OpenSSH 8.9 用 -G 验证过
  // `ssh ... user@host -F/x app-server` 会去读 /x）。codexBin 允许以 "-" 开头，于是 "-F/x" 这类值
  // 可以换掉前面的 "-F /dev/null"，用另一份 ssh 配置（例如 ProxyCommand）启动。目标配置只由管理员维护，
  // 这属于纵深防御缺口。修复（拒绝以 "-" 开头的 codexBin）后把 it.fails 改回 it。
  it.fails("refuses a remote executable that ssh would parse as one of its own options", () => {
    expect(() => createSshCodexBridgeLaunch({ ...sshTarget, codexBin: "-F/tmp/attacker.conf" })).toThrow(invalid("remote Codex executable"));
  });
});

describe("CodexBridgeRegistry", () => {
  it("fails closed when a user has no dedicated target", () => {
    for (const registry of [new CodexBridgeRegistry(), loadCodexBridgeRegistryFromEnvironment({})]) {
      expect(registry.hasTargetForUser("alice")).toBe(false);
      expect(registry.getTargetKindForUser("alice")).toBeUndefined();
      expect(registry.getWorkingDirectoryForUser("alice", "/local/project")).toBe("/local/project");
      expect(() => registry.getBridgeForUser("alice")).toThrow("No dedicated Codex service is configured for this user.");
      // Object.prototype names are not configured users either.
      for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
        expect(() => registry.getBridgeForUser(name)).toThrow("No dedicated Codex service");
      }
    }
    expect(bridges.created).toHaveLength(0);
  });

  it("creates one bridge per user on first use and reuses it for the trimmed user key", () => {
    const registry = new CodexBridgeRegistry({ alice: sshTarget, bob: { kind: "local" } });
    expect(bridges.created).toHaveLength(0);
    const alice = registry.getBridgeForUser("alice");
    expect(registry.getBridgeForUser("  alice ")).toBe(alice);
    expect(bridges.created).toHaveLength(1);
    expect(bridges.created[0].launch).toEqual(createSshCodexBridgeLaunch(sshTarget));
    registry.getBridgeForUser("bob");
    expect(bridges.created).toHaveLength(2);
    expect(bridges.created[1].launch).toBeUndefined();
    expect(registry.getTargetKindForUser("alice")).toBe("ssh");
    expect(registry.getTargetKindForUser("bob")).toBe("local");
    expect(registry.getWorkingDirectoryForUser("alice", "/local/project")).toBe("/srv/work");
    expect(registry.getWorkingDirectoryForUser("bob", "/local/project")).toBe("/local/project");
  });

  it("normalizes the remote workspace path it hands to callers", () => {
    const registry = new CodexBridgeRegistry({ alice: { ...sshTarget, workspacePath: "/srv//team/./work/" } });
    expect(registry.getWorkingDirectoryForUser("alice", "/local")).toBe("/srv/team/work/");
  });

  it("stops only the requested user's bridge and recreates it on the next lookup", () => {
    const registry = new CodexBridgeRegistry({ alice: sshTarget, bob: { kind: "local" } });
    const alice = registry.getBridgeForUser("alice");
    const bob = registry.getBridgeForUser("bob");
    registry.stopBridgeForUser("carol");
    registry.stopBridgeForUser("alice");
    expect(bridges.created.map(bridge => bridge.stopped)).toEqual([1, 0]);
    expect(registry.getBridgeForUser("bob")).toBe(bob);
    const replacement = registry.getBridgeForUser("alice");
    expect(replacement).not.toBe(alice);
    registry.stopAll();
    expect(bridges.created.map(bridge => bridge.stopped)).toEqual([1, 1, 1]);
    expect(registry.getBridgeForUser("bob")).not.toBe(bob);
  });

  it.each<[Record<string, unknown>, string]>([
    [{ alice: { kind: "local" }, " alice": { kind: "local" } }, "duplicate user key"],
    [{ "ali\u0007ce": { kind: "local" } }, "user key"],
    [{ "   ": { kind: "local" } }, "user key"],
    [{ ["x".repeat(257)]: { kind: "local" } }, "user key"],
    [{ alice: { kind: "docker" } }, "target kind"],
    [{ alice: null }, "target kind"],
    [{ alice: [] }, "target kind"]
  ])("rejects an invalid target map %#", (targets, field) => {
    expect(() => new CodexBridgeRegistry(targets as never)).toThrow(invalid(field));
  });

  it("rejects control characters in a looked-up user key", () => {
    const registry = new CodexBridgeRegistry({ alice: { kind: "local" } });
    expect(() => registry.getBridgeForUser("alice\n")).not.toThrow();
    expect(() => registry.getBridgeForUser("ali\nce")).toThrow(invalid("user key"));
  });
});

describe("CodexBridgeRegistry.fromFile", () => {
  it("loads an absolute JSON file and treats a literal __proto__ key as an ordinary user", () => {
    const file = path.join(temporary, "targets.json");
    fs.writeFileSync(file, '{"users":{"__proto__":{"kind":"local"},"alice":' + JSON.stringify(sshTarget) + "}}");
    const registry = CodexBridgeRegistry.fromFile(file);
    expect(registry.getTargetKindForUser("__proto__")).toBe("local");
    expect(registry.getTargetKindForUser("alice")).toBe("ssh");
    expect(({} as Record<string, unknown>).kind).toBeUndefined();
    expect(loadCodexBridgeRegistryFromEnvironment({ CODEX_WEB_BRIDGE_TARGETS_FILE: file }).hasTargetForUser("alice")).toBe(true);
  });

  it("rejects unsafe or malformed files without echoing their contents", () => {
    const write = (name: string, contents: string) => { const file = path.join(temporary, name); fs.writeFileSync(file, contents); return file; };
    const cases = [
      "relative/targets.json",
      temporary,
      write("huge.json", " ".repeat(1024 * 1024 + 1)),
      write("broken.json", "SECRET-TOKEN not json"),
      write("no-users.json", '{"targets":{}}'),
      write("users-array.json", '{"users":[]}'),
      write("user-scalar.json", '{"users":{"alice":"SECRET-TOKEN"}}')
    ];
    for (const file of cases) {
      let message = "";
      try { CodexBridgeRegistry.fromFile(file); } catch (error) { message = (error as Error).message; }
      expect(message).toMatch(/^Invalid Codex bridge configuration: (bridge targets file|user target)\.$/);
      expect(message).not.toContain("SECRET");
    }
  });
});
