/** Parses codex runtime stderr for remote-compaction failures. The native
 * runtime logs them at WARN and then may wait forever; the web console must
 * surface the upstream reason instead of spinning silently. */
export interface CompactFailure { turnId: string; reason: string; retries: number | null; maxRetries: number | null; final: boolean }

const ANSI = /\x1b\[[0-9;]*m/g;
const PATTERN = /remote compaction[^\n]*?failed[^\n]*?turn_id=(\S+)[^\n]*?compact_error=(.+)$/;

export function parseCompactFailures(text: string): CompactFailure[] {
  const found: CompactFailure[] = [];
  for (const raw of text.split("\n")) {
    const match = PATTERN.exec(raw.replace(ANSI, "").trimEnd());
    if (!match) continue;
    const clean = raw.replace(ANSI, "");
    const retries = /\bretries=(\d+)/.exec(clean); const max = /\bmax_retries=(\d+)/.exec(clean);
    const r = retries ? Number(retries[1]) : null; const m = max ? Number(max[1]) : null;
    // Codex logs this before each delayed retry; only the last one is terminal.
    found.push({ turnId: match[1], reason: match[2].trim().slice(0, 300), retries: r, maxRetries: m, final: r !== null && m !== null && r >= m });
  }
  return found;
}

export function compactFailureMessage(reason: string): string {
  const capacity = /at capacity/i.test(reason);
  return capacity
    ? `上下文压缩失败：OpenAI 服务端多次返回「模型容量不足」(${reason})。这是官方服务端繁忙（没有图片的会话也会遇到），本轮已自动中断。请稍后输入“继续”重试，或切换到其他模型；会话里图片很多时压缩请求更大，也更容易失败。`
    : `上下文压缩失败：服务端返回「${reason}」。本轮已自动中断，请输入“继续”重试；若反复失败，请新开对话。`;
}
