// Thread export rendering (markdown/json) (moved verbatim from routes.ts).
import { serverConfig } from "./config.js";
import type { ProjectStore } from "./db.js";
import { resolveProjectPath } from "./pathPolicy.js";
import { expandHomePath, cleanSshScalar } from "./localSendSsh.js";
import { asRecord, stringOrNull, numberOrNull, safeUploadName, safeFolderSegment, timestampSegment, searchableTextFromValue } from "./routeUtils.js";

export function validateServerOutputPath(value: string | undefined, settings: ReturnType<ProjectStore["getLocalSendSettings"]>): string {
  const outputPath = cleanSshScalar(value?.trim() || settings.outputPath || "/tmp/codex_remote_exports", "4090-left 临时中转目录");
  if (!outputPath) {
    throw new Error("请先在设置里填写 4090-left 临时中转目录。");
  }
  return resolveProjectPath(expandHomePath(outputPath), serverConfig.projectRoot, { allowOutsideRoot: true });
}

export function exportFileName(thread: Record<string, unknown>, threadId: string, format: "markdown" | "json"): string {
  const title = stringOrNull(thread.name) ?? stringOrNull(thread.preview) ?? threadId;
  const compactTitle = safeFolderSegment(title.split(/\r?\n/)[0]?.slice(0, 48) || threadId, "thread");
  return safeUploadName(`${timestampSegment()}_${compactTitle}.${format === "markdown" ? "md" : "json"}`);
}

function exportItemLabel(item: Record<string, unknown>): string {
  const token = `${String(item.role ?? "")} ${String(item.type ?? "")} ${String(item.tool ?? "")}`.toLowerCase();
  if (token.includes("user")) {
    return "用户";
  }
  if (token.includes("assistant") || token.includes("agent")) {
    return "Codex";
  }
  if (token.includes("tool") || token.includes("command") || typeof item.command === "string" || typeof item.aggregatedOutput === "string") {
    return item.tool ? `工具 · ${String(item.tool)}` : "工具";
  }
  return String(item.type ?? "系统") || "系统";
}

function exportItemText(item: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof item.command === "string" && item.command.trim()) {
    parts.push(`命令：\n\n\`\`\`bash\n${item.command.trim()}\n\`\`\``);
  } else {
    const text = searchableTextFromValue(item.text ?? item.message ?? item.content ?? item.input ?? item.prompt ?? item.value ?? item.output).trim();
    if (text) {
      parts.push(text);
    }
  }
  if (typeof item.savedPath === "string" && item.savedPath.trim()) {
    parts.push(`文件：${item.savedPath.trim()}`);
  }
  if (typeof item.imagePath === "string" && item.imagePath.trim() && item.imagePath !== item.savedPath) {
    parts.push(`图片：${item.imagePath.trim()}`);
  }
  if (typeof item.aggregatedOutput === "string" && item.aggregatedOutput.trim()) {
    parts.push(`输出：\n\n\`\`\`text\n${item.aggregatedOutput.trim()}\n\`\`\``);
  }
  return parts.join("\n\n").trim();
}

function renderThreadMarkdown(thread: Record<string, unknown>, project: { name: string; rootPath: string }, threadId: string): string {
  const title = stringOrNull(thread.name) ?? stringOrNull(thread.preview) ?? threadId;
  const createdAt = numberOrNull(thread.createdAt) ? new Date((numberOrNull(thread.createdAt) ?? 0) * 1000).toISOString() : "";
  const updatedAt = numberOrNull(thread.updatedAt) ? new Date((numberOrNull(thread.updatedAt) ?? 0) * 1000).toISOString() : "";
  const lines: string[] = [
    `# ${title}`,
    "",
    `- Thread ID: ${threadId}`,
    `- Project: ${project.name}`,
    `- Project path: ${project.rootPath}`,
    `- Exported at: ${new Date().toISOString()}`
  ];
  if (createdAt) lines.push(`- Created at: ${createdAt}`);
  if (updatedAt) lines.push(`- Updated at: ${updatedAt}`);
  lines.push("");

  const turns = Array.isArray(thread.turns) ? thread.turns : [];
  turns.forEach((turnValue, turnIndex) => {
    const turn = asRecord(turnValue);
    lines.push(`## Turn ${turnIndex + 1}`);
    lines.push("");
    const items = Array.isArray(turn.items) ? turn.items : [];
    items.forEach((itemValue) => {
      const item = asRecord(itemValue);
      const body = exportItemText(item);
      if (!body) {
        return;
      }
      lines.push(`### ${exportItemLabel(item)}`);
      lines.push("");
      lines.push(body);
      lines.push("");
    });
  });

  return `${lines.join("\n").replace(/\n{4,}/g, "\n\n\n").trim()}\n`;
}

export function renderThreadExport(thread: Record<string, unknown>, project: { name: string; rootPath: string }, threadId: string, format: "markdown" | "json"): { content: string; mime: string } {
  if (format === "json") {
    return {
      content: `${JSON.stringify({ exportedAt: new Date().toISOString(), project, thread }, null, 2)}\n`,
      mime: "application/json; charset=utf-8"
    };
  }
  return {
    content: renderThreadMarkdown(thread, project, threadId),
    mime: "text/markdown; charset=utf-8"
  };
}
