import { useState } from "react";
import { X } from "./PanelIcons";

const recipient = "lzc";
const receiptKey = "codex:shared-quota-warning:2026-11-23:lzc";

function wasDismissed(): boolean {
  try {
    return localStorage.getItem(receiptKey) === "1";
  } catch {
    return false;
  }
}

export function SharedQuotaWarning({ userId }: { userId: string }) {
  const [dismissed, setDismissed] = useState(wasDismissed);
  if (userId !== recipient || dismissed) return null;

  function dismiss() {
    try {
      localStorage.setItem(receiptKey, "1");
    } catch {
      // The warning can still be closed for this visit.
    }
    setDismissed(true);
  }

  return <div className="errorBanner" role="alert" aria-label="系统警告：共享额度">
    <span className="errorBannerMessage">
      <strong>系统警告 · 共享 GPT 额度</strong>　请控制用量。长任务尽量串行，为其他用户留出额度。
    </span>
    <button type="button" className="iconButton errorBannerDismiss" aria-label="关闭共享额度警告" onClick={dismiss}>
      <X size={16} />
    </button>
  </div>;
}
