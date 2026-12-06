/**
 * The address bar names the open conversation: `?project=<id>&thread=<id>`.
 * Desktop pushes a history entry per conversation switch so Back/Forward move
 * between conversations; the phone shell only replaces (extra entries would turn
 * iOS screen edges into Safari's page swipe, see mobile/mobileLayers.ts) and
 * always keeps the current `history.state`, which may be a mobile layer fence.
 */
export type ThreadLocation = { projectId: string; threadId: string | null };

export function readThreadLocation(search = typeof location === "undefined" ? "" : location.search): ThreadLocation | null {
  const params = new URLSearchParams(search);
  const projectId = params.get("project");
  if (!projectId) return null;
  return { projectId, threadId: params.get("thread") || null };
}

/** The URL for a location, keeping unrelated parameters (e.g. `mobile-ui`) and the hash. */
export function threadLocationUrl(target: ThreadLocation, current: Pick<Location, "pathname" | "search" | "hash">): string {
  const params = new URLSearchParams(current.search);
  params.delete("project");
  params.delete("thread");
  const next = new URLSearchParams();
  next.set("project", target.projectId);
  if (target.threadId) next.set("thread", target.threadId);
  for (const [key, value] of params) next.append(key, value);
  return `${current.pathname}?${next}${current.hash}`;
}

/**
 * Write the location. `push` only when it actually names another conversation;
 * an update inside the same conversation (or a phone) replaces the entry.
 */
export function writeThreadLocation(target: ThreadLocation, mode: "push" | "replace", host: Window = window): "push" | "replace" | "none" {
  const url = threadLocationUrl(target, host.location);
  const now = `${host.location.pathname}${host.location.search}${host.location.hash}`;
  if (url === now) return "none";
  const previous = readThreadLocation(host.location.search);
  const same = previous?.projectId === target.projectId && (previous?.threadId ?? null) === target.threadId;
  const effective = mode === "push" && !same && previous ? "push" : "replace";
  try {
    if (effective === "push") host.history.pushState({ ...(host.history.state ?? {}), codexThread: target }, "", url);
    else host.history.replaceState(host.history.state, "", url);
  } catch { return "none"; }
  return effective;
}

const lastThreadKey = (userId: string) => `codex-web-last-thread:${userId}`;

export function readLastThread(storage: Storage | null, userId: string): ThreadLocation | null {
  try {
    const value = JSON.parse(storage?.getItem(lastThreadKey(userId)) ?? "null") as Partial<ThreadLocation> | null;
    return value && typeof value.projectId === "string" && typeof value.threadId === "string" && value.projectId && value.threadId
      ? { projectId: value.projectId, threadId: value.threadId } : null;
  } catch { return null; }
}

export function writeLastThread(storage: Storage | null, userId: string, value: ThreadLocation | null) {
  try {
    if (value?.threadId) storage?.setItem(lastThreadKey(userId), JSON.stringify({ projectId: value.projectId, threadId: value.threadId }));
    else storage?.removeItem(lastThreadKey(userId));
  } catch { /* Storage can be disabled. */ }
}
