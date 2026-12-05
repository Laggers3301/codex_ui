/** Why an exact search jump did not reach its message. */
export type SearchRevealOutcome =
  | { status: "found" }
  /** The user moved to another conversation or view meanwhile: say nothing. */
  | { status: "stale" }
  | { status: "unresolved" }
  | { status: "locate-failed" }
  | { status: "page-failed" }
  | { status: "not-in-page" }
  | { status: "not-rendered"; turnId: string };

export type SearchMissStatus = Exclude<SearchRevealOutcome["status"], "found" | "stale">;

/** Where the view ended up after a missed jump. */
export type SearchFallbackLanding =
  /** Scrolled to the turn that contains the hit. */
  | "turn"
  /** A history page around the hit is shown. */
  | "nearby"
  /** The hit's page could not be loaded; the latest page is shown instead. */
  | "latest"
  /** No position is known for the hit; the current page is kept. */
  | "current"
  /** No page could be loaded. */
  | "none";

const missReasons: Record<SearchMissStatus, string> = {
  unresolved: "搜索结果缺少消息标识",
  "locate-failed": "历史索引里找不到它的位置（可能来自迁移或压缩前的记录）",
  "page-failed": "它所在的历史页加载失败",
  "not-in-page": "加载出的历史页里没有它（可能已被压缩，或因记录过大被裁剪）",
  "not-rendered": "消息内容较长，尚未渲染出来"
};

const landingTexts: Record<SearchFallbackLanding, string> = {
  turn: "已跳到它所在的轮次，请在附近查看。",
  nearby: "已停在它附近能加载到的历史。",
  latest: "已退回最近能加载的一页（最新历史），可稍后再试。",
  current: "已保留当前位置，可换个关键词重试。",
  none: "暂时无法加载这段历史，请稍后重试搜索。"
};

export function searchFallbackNotice(status: SearchMissStatus, landing: SearchFallbackLanding): string {
  return `未能精确定位这条消息：${missReasons[status]}。${landingTexts[landing]}`;
}

/**
 * Pages to try, nearest first, when the hit's own page failed to load: the
 * server's page cursor for the hit (if it differs from the one that failed),
 * then the latest page (`undefined`).
 */
export function searchFallbackCursors(failedCursors: ReadonlyArray<string | undefined>, hitCursor: string | undefined): Array<string | undefined> {
  const failed = new Set(failedCursors);
  const candidates: Array<string | undefined> = [];
  if (hitCursor && !failed.has(hitCursor)) candidates.push(hitCursor);
  if (!failed.has(undefined)) candidates.push(undefined);
  return candidates;
}
