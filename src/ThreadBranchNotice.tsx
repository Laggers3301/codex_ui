import { useEffect, useState } from "react";
import { X } from "./PanelIcons";

type Branch = { threadId: string; account: string };

export function ThreadBranchNotice({ projectId, sourceThreadId, onOpen }: {
  projectId: string;
  sourceThreadId: string;
  onOpen: (threadId: string, projectId: string) => void;
}) {
  const url = "/api/projects/" + encodeURIComponent(projectId)
    + "/threads/" + encodeURIComponent(sourceThreadId) + "/branch-notice";
  const [branch, setBranch] = useState<Branch | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void fetch(url, { cache: "no-store", signal: controller.signal }).then(async response => {
      if (!response.ok) return;
      const result = await response.json() as { data: Branch | null };
      if (!controller.signal.aborted) setBranch(result.data);
    }).catch(() => {});
    return () => controller.abort();
  }, [url]);

  async function dismiss(open: boolean) {
    if (!branch || saving) return;
    setSaving(true);
    setFailed(false);
    try {
      const response = await fetch(url, { method: "POST" });
      if (!response.ok) throw new Error("Dismiss failed");
      setBranch(null);
      if (open) onOpen(branch.threadId, projectId);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  if (!branch) return null;
  return <div className="errorBanner accountBranchNotice" role="alert" aria-label="会话已迁移">
    <span className="errorBannerMessage">
      此会话使用的 0803 账号额度不足。请在已迁移到 {branch.account.slice(-4)} 的分支中继续。
      {failed ? " 提示关闭失败，请重试。" : ""}
    </span>
    <button className="providerErrorModel" type="button" disabled={saving} onClick={() => void dismiss(true)}>打开已迁移分支</button>
    <button className="iconButton errorBannerDismiss" type="button" aria-label="关闭迁移提示" disabled={saving} onClick={() => void dismiss(false)}>
      <X size={16} />
    </button>
  </div>;
}
