/**
 * High-frequency text of streaming agent messages, kept outside React state.
 *
 * App keeps the structural live state (which messages exist, their phase, completion, ordering) and receives
 * plain text growth only a few times per second. LiveAgentStreamMessage subscribes here and renders every
 * delta without re-rendering the whole App tree (sidebar, composer, every mounted turn).
 */
type Listener = () => void;

const texts = new Map<string, string>();
const listeners = new Map<string, Set<Listener>>();

export const liveSegmentKey = (itemId: string) => `segment:${itemId}`;
export const liveSourceKey = (sourceId: string) => `source:${sourceId}`;

export function publishLiveAgentText(key: string, text: string | undefined): void {
  if (text === undefined) {
    if (!texts.delete(key)) return;
  } else {
    if (texts.get(key) === text) return;
    texts.set(key, text);
  }
  listeners.get(key)?.forEach(listener => listener());
}

export function readLiveAgentText(key: string | undefined): string | undefined {
  return key ? texts.get(key) : undefined;
}

export function subscribeLiveAgentText(key: string | undefined, listener: Listener): () => void {
  if (!key) return () => {};
  const set = listeners.get(key) ?? new Set<Listener>();
  listeners.set(key, set);
  set.add(listener);
  return () => {
    set.delete(listener);
    if (!set.size && listeners.get(key) === set) listeners.delete(key);
  };
}

/** Never show older text than the React snapshot: only extend it with text the stream already delivered. */
export function freshestLiveText(snapshot: string, stored: string | undefined): string {
  return stored !== undefined && stored.length > snapshot.length && stored.startsWith(snapshot) ? stored : snapshot;
}
