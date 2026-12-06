import { useEffect, useState } from "react";
import { listSubagentThreads } from "./api";
import type { SubagentDirectoryPage, SubagentThreadSummary } from "./types";
const emptyDirectory = { rows: [] as SubagentThreadSummary[] };

export function sameSubagentDirectory(current: SubagentThreadSummary[], next: SubagentThreadSummary[]): boolean {
  return current.length === next.length && current.every((agent, index) => {
    const other = next[index];
    return agent.id === other.id && agent.name === other.name && agent.parentThreadId === other.parentThreadId
      && agent.inherited === other.inherited && agent.inheritedFromThreadId === other.inheritedFromThreadId
      && agent.model === other.model && agent.reasoningEffort === other.reasoningEffort
      && agent.state === other.state && agent.updatedAt === other.updatedAt
      && agent.createdAt === other.createdAt && agent.lastTaskAt === other.lastTaskAt;
  });
}

/** Refresh while the parent turn runs (children report progress). */
export const subagentPollRunningMs = 5_000;
/** Children still marked running after the parent turn ended (usually finishing or stale). */
export const subagentPollIdleMs = 15_000;

/** Discover this thread's children independently of its history window. Hidden pages do not poll. */
export function useSubagentDirectory(userId: string, projectId: string | undefined, threadId: string | undefined, enabled: boolean, parentRunning: boolean): { rows: SubagentThreadSummary[]; page?: SubagentDirectoryPage } {
  const scope = `${userId}:${projectId ?? ""}:${threadId ?? ""}`;
  const [snapshot, setSnapshot] = useState<{ scope: string; rows: SubagentThreadSummary[]; page?: SubagentDirectoryPage } | null>(null);
  useEffect(() => {
    if (!enabled || !projectId || !threadId) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let parkedWhileHidden = false;
    const later = (delayMs: number) => {
      timer = setTimeout(() => {
        // A hidden page skips the read and resumes as soon as it is shown again.
        if (document.hidden) { parkedWhileHidden = true; return; }
        void load();
      }, delayMs);
    };
    const load = async () => {
      try {
        const response = await listSubagentThreads(projectId, threadId, controller.signal);
        if (controller.signal.aborted) return;
        setSnapshot(current => current?.scope === scope && sameSubagentDirectory(current.rows, response.data) && JSON.stringify(current.page) === JSON.stringify(response.page) ? current : { scope, rows: response.data, page: response.page });
        const childrenActive = (response.page?.activeCount ?? 0) > 0 || response.data.some(agent => ["running", "waiting", "dispatched"].includes(agent.state));
        if (parentRunning || childrenActive) later(parentRunning ? subagentPollRunningMs : subagentPollIdleMs);
      } catch {
        // A historical entry remains readable even during a transient outage.
        if (!controller.signal.aborted && parentRunning) later(10_000);
      }
    };
    const shown = () => { if (!document.hidden && parkedWhileHidden) { parkedWhileHidden = false; void load(); } };
    document.addEventListener("visibilitychange", shown);
    void load();
    return () => { controller.abort(); clearTimeout(timer); document.removeEventListener("visibilitychange", shown); };
  }, [scope, projectId, threadId, enabled, parentRunning]);
  return enabled && snapshot?.scope === scope ? snapshot : emptyDirectory;
}
