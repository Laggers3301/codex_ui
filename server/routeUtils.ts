// Small helpers shared by routes.ts and the modules split out of it (moved verbatim from routes.ts).
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

export const execFileAsync = promisify(execFile);
export const uploadRoot = process.env.CODEX_WEB_UPLOAD_TMP_DIR ?? "/tmp/codex_remote_uploads";
// Default Codex cwd per logged-in user. This prevents generated artifacts from
// accumulating in /home/example-user while retaining historical shared-home projects.
export const userWorkspaceRoot = process.env.CODEX_WEB_USER_WORKSPACE_ROOT ?? "/srv/codex_zerotier_remote/users";

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function safeUploadName(filename: string): string {
  const basename = path.basename(filename).normalize("NFC").replace(/[^\w.\-() \u4e00-\u9fff]/g, "_");
  return basename.replace(/^\.+$/, "") || "upload";
}

export function safeFolderSegment(value: string, fallback: string): string {
  const segment = value.normalize("NFC").replace(/[^\w.\-() \u4e00-\u9fff]/g, "_").replace(/^\.+$/, "");
  return segment || fallback;
}

export function timestampSegment(date = new Date()): string {
  const pad = (value: number, length = 2) => String(value).padStart(length, "0");
  return [
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`,
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`,
    pad(date.getMilliseconds(), 3)
  ].join("_");
}

export function requestClientHost(request: { headers: Record<string, unknown>; ip?: string }): string {
  const forwarded = request.headers["x-forwarded-for"];
  const raw = typeof forwarded === "string" && forwarded.trim()
    ? forwarded.split(",")[0]?.trim()
    : request.ip ?? "";
  return raw.replace(/^::ffff:/, "");
}

export function searchableTextFromValue(value: unknown, depth = 0): string {
  if (value === null || value === undefined || depth > 5) {
    return "";
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value.slice(0, 120).map((item) => searchableTextFromValue(item, depth + 1)).join("\n");
  }
  if (typeof value === "object") {
    return Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !/(token|secret|authorization|cookie|api[_-]?key)/i.test(key))
      .slice(0, 120)
      .map(([, item]) => searchableTextFromValue(item, depth + 1))
      .join("\n");
  }
  return "";
}
