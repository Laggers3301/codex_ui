/**
 * Per-conversation composer drafts.
 *
 * A draft belongs to a conversation (`threadId`) or to the new-conversation page
 * of a workspace (`new:<projectId>`). Switching conversations stores the current
 * draft and restores the target's. Text is written to localStorage after a short
 * pause so a reload keeps it; attachments keep only server-side metadata (the
 * uploaded file already lives on the server), never the File object itself.
 */
export const DRAFT_DEBOUNCE_MS = 500;
export const DRAFT_LIMIT = 50;
const PREFIX = "codex-web-draft:v1:";

export interface DraftUpload {
  name: string;
  path: string;
  relativePath: string;
  size: number;
  mime: string;
  rawUrl: string;
  isImage: boolean;
  sourceFile: File | null;
  uploading?: boolean;
  uploadDir?: string;
}
export interface ComposerDraft<U extends DraftUpload = DraftUpload> { text: string; uploads: U[] }
type Persisted = { v: 1; savedAt: number; text: string; uploads: Array<Omit<DraftUpload, "sourceFile" | "uploading">> };

export const newThreadDraftKey = (projectId: string) => `new:${projectId}`;
export const draftStorageKey = (userId: string, key: string) => `${PREFIX}${userId}:${key}`;
export const isEmptyDraft = (draft: ComposerDraft | null | undefined) => !draft || (!draft.text.trim() && !draft.uploads.length);

function persistable(draft: ComposerDraft): Persisted | null {
  const uploads = draft.uploads.filter(upload => !upload.uploading && upload.relativePath && upload.rawUrl)
    .map(({ name, path, relativePath, size, mime, rawUrl, isImage, uploadDir }) => ({ name, path, relativePath, size, mime, rawUrl, isImage, ...(uploadDir ? { uploadDir } : {}) }));
  if (!draft.text.trim() && !uploads.length) return null;
  return { v: 1, savedAt: Date.now(), text: draft.text, uploads };
}

function parse(raw: string | null): Persisted | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<Persisted>;
    if (value?.v !== 1 || typeof value.text !== "string" || !Array.isArray(value.uploads)) return null;
    const uploads = value.uploads.filter((upload): upload is Persisted["uploads"][number] => Boolean(upload)
      && typeof upload.name === "string" && typeof upload.path === "string" && typeof upload.relativePath === "string"
      && typeof upload.rawUrl === "string" && typeof upload.size === "number" && typeof upload.mime === "string");
    return { v: 1, savedAt: Number(value.savedAt) || 0, text: value.text.slice(0, 200_000), uploads };
  } catch { return null; }
}

/** Keep only the newest `limit` drafts of this user. */
export function pruneDrafts(storage: Storage, userId: string, limit = DRAFT_LIMIT) {
  const prefix = `${PREFIX}${userId}:`;
  const rows: Array<{ key: string; savedAt: number }> = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key?.startsWith(prefix)) rows.push({ key, savedAt: parse(storage.getItem(key))?.savedAt ?? 0 });
  }
  if (rows.length <= limit) return;
  rows.sort((a, b) => b.savedAt - a.savedAt);
  for (const row of rows.slice(limit)) storage.removeItem(row.key);
}

export class ComposerDraftStore<U extends DraftUpload = DraftUpload> {
  private memory = new Map<string, ComposerDraft<U>>();
  private pending = new Map<string, ComposerDraft<U>>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly storage: Storage | null, private readonly userId: string, private readonly delay = DRAFT_DEBOUNCE_MS) {}

  read(key: string): ComposerDraft<U> | null {
    const live = this.memory.get(key);
    if (live) return live;
    if (this.pending.has(key)) return null;
    try {
      const saved = parse(this.storage?.getItem(draftStorageKey(this.userId, key)) ?? null);
      return saved ? { text: saved.text, uploads: saved.uploads.map(upload => ({ ...upload, sourceFile: null }) as U) } : null;
    } catch { return null; }
  }

  /** Remember a draft now and persist it after the debounce; an empty draft deletes it. */
  write(key: string, draft: ComposerDraft<U>) {
    if (isEmptyDraft(draft)) this.memory.delete(key);
    else this.memory.set(key, { text: draft.text, uploads: [...draft.uploads] });
    this.pending.set(key, draft);
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), this.delay);
  }

  remove(key: string) { this.write(key, { text: "", uploads: [] }); }

  /** An upload finishing after its conversation was switched away still lands in that conversation's draft. */
  updateUploads(update: (uploads: U[]) => U[]) {
    for (const [key, draft] of [...this.memory]) {
      const uploads = update(draft.uploads);
      if (uploads.length === draft.uploads.length && uploads.every((upload, index) => upload === draft.uploads[index])) continue;
      this.write(key, { text: draft.text, uploads });
    }
  }

  flush() {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (!this.storage || !this.pending.size) { this.pending.clear(); return; }
    try {
      for (const [key, draft] of this.pending) {
        const value = persistable(draft);
        if (value) this.storage.setItem(draftStorageKey(this.userId, key), JSON.stringify(value));
        else this.storage.removeItem(draftStorageKey(this.userId, key));
      }
      pruneDrafts(this.storage, this.userId);
    } catch { /* Full or disabled storage: the in-memory draft still survives switches. */ }
    this.pending.clear();
  }
}
