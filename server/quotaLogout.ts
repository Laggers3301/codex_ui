import fs from "node:fs";
import path from "node:path";

type RecordValue = Record<string, unknown>;
const record = (v: unknown): RecordValue => v && typeof v === "object" ? v as RecordValue : {};
export const quotaLogoutFile = (home: string) => path.join(home, ".web-quota-logout");

/** Use only a live Codex-wide subscription response; Credits are intentionally ignored. */
export function subscriptionIsExhausted(value: unknown, now = Date.now()): boolean {
  const limits = record(record(value).rateLimits);
  if (limits.limitId != null && limits.limitId !== "codex") return false;
  return [limits.primary, limits.secondary].some(value => {
    const w = record(value);
    return typeof w.usedPercent === "number" && Number.isFinite(w.usedPercent) && w.usedPercent >= 100
      && (w.resetsAt == null || typeof w.resetsAt === "number" && w.resetsAt * 1000 > now);
  });
}

/** Terminate only native Codex processes using this exact local credential directory. */
export async function stopRemainingLocalCodex(home: string): Promise<void> {
  if (process.platform !== "linux") throw new Error("Scoped Codex logout is supported on Linux only");
  const uid = process.getuid?.(), target = fs.realpathSync(home);
  const matching = () => fs.readdirSync("/proc").flatMap(name => {
    if (!/^\d+$/.test(name)) return [];
    const dir = "/proc/" + name;
    try {
      if (fs.statSync(dir).uid !== uid || !/^codex(?:-x86_64-unknown-linux-musl)?(?: \(deleted\))?$/.test(path.basename(fs.readlinkSync(dir + "/exe")))) return [];
      const homeEnv = fs.readFileSync(dir + "/environ", "utf8").split("\0").find(v => v.startsWith("CODEX_HOME="));
      return homeEnv && fs.realpathSync(homeEnv.slice(11)) === target ? [Number(name)] : [];
    } catch { return []; }
  });
  for (const pid of matching()) {
    try { process.kill(pid, "SIGTERM"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  }
  for (let i = 0; i < 20; i++) {
    if (!matching().length) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error("A native Codex process for this account has not stopped");
}
