import path from "node:path";
import { Worker } from "node:worker_threads";
import { serverConfig } from "./config.js";
import type { ThreadOwner } from "./db.js";

export interface ChatSearchResponse {
  data: Array<Record<string, unknown>>;
  total: number;
  nextOffset: number | null;
  indexing: boolean;
  pendingThreads?: number;
  generation: number;
  indexError?: string | null;
}

export interface ChatThreadHitsResponse {
  // Display hits of migrated history have no native ordinal; their cursor addresses display.sqlite.
  data: Array<{ threadId: string; turnId: string; itemId: string; ordinal?: number; query: string; snippet: string; cursor: string }>;
  total: number;
  indexing: boolean;
}

let worker: Worker | null = null;
let sequence = 0;
const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();

export function startChatSearch(): Worker {
  if (worker) return worker;
  // The parent's --max-old-space-size overrides worker resourceLimits unless
  // removed from inherited execArgv. Keep loaders, but isolate search's heap.
  const execArgv: string[] = [];
  for (let i = 0; i < process.execArgv.length; i++) {
    const arg = process.execArgv[i];
    if (/^--max[-_]old[-_]space[-_]size(?:=|$)/.test(arg)) { if (!arg.includes("=")) i++; continue; }
    execArgv.push(arg);
  }
  const instance = new Worker(new URL("./chatSearchWorker.mjs", import.meta.url), { execArgv, resourceLimits: {
    maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16, stackSizeMb: 4
  }, workerData: {
    sourcePath: process.env.CODEX_THREAD_INDEX_DB ?? path.join(serverConfig.dataDir, "thread-events.sqlite"),
    searchPath: process.env.CODEX_CHAT_SEARCH_DB ?? path.join(serverConfig.dataDir, "chat-search.sqlite")
  } });
  worker = instance;
  instance.on("message", (message) => {
    if (message.warning) { console.warn("Chat search index:", message.warning); return; }
    if (message.info) { console.log("Chat search index:", message.info); return; }
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(message.error));
    else entry.resolve(message.result);
  });
  const failed = (error: Error) => {
    if (worker !== instance) return;
    worker = null;
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  };
  instance.on("error", failed);
  instance.on("exit", () => failed(new Error("Chat search worker stopped")));
  instance.unref();
  return instance;
}

export function searchChatThreads(owners: ThreadOwner[], query: string, options: { offset?: number; limit?: number } = {}, signal?: AbortSignal): Promise<ChatSearchResponse> {
  if (signal?.aborted) return Promise.reject(new Error("Search cancelled"));
  const instance = startChatSearch();
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const finish = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); pending.delete(id); };
    const abort = () => { finish(); reject(new Error("Search cancelled")); };
    const timer = setTimeout(() => { finish(); reject(new Error("Chat search timed out")); }, 15_000);
    signal?.addEventListener("abort", abort, { once: true });
    pending.set(id, { resolve: value => { finish(); resolve(value); }, reject: error => { finish(); reject(error); } });
    // The ownership boundary is resolved on the server, never supplied by clients.
    instance.postMessage({ id, owners: owners.map(({ threadId, projectId, rootPath, displayName, createdAt, updatedAt }) =>
      ({ threadId, projectId, rootPath, displayName, createdAt, updatedAt })), query, options });
  });
}

function askWorker<T>(message: Record<string, unknown>): Promise<T> {
  const instance = startChatSearch();
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error("Chat search timed out")); }, 15_000);
    pending.set(id, {
      resolve: value => { clearTimeout(timer); pending.delete(id); resolve(value); },
      reject: error => { clearTimeout(timer); pending.delete(id); reject(error); }
    });
    instance.postMessage({ ...message, id });
  });
}

export function searchChatThreadHits(threadId: string, query: string, limit = 1000): Promise<ChatThreadHitsResponse> {
  return askWorker({ type: "threadHits", threadId, query, limit });
}

/** Scans a migrated thread's display.sqlite in the search worker, off the request thread. */
export function searchMigrationDisplayHits(file: string, threadId: string, transferId: string, query: string, limit = 1000): Promise<{ data: ChatThreadHitsResponse["data"]; total: number }> {
  return askWorker({ type: "displayHits", file, threadId, transferId, query, limit });
}
