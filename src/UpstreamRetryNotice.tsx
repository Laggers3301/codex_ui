import { useState } from "react";
import { createPortal } from "react-dom";
import { X } from "./PanelIcons";
import { isWarningProgress, turnProgressText, type TurnProgress } from "./turnProgress";
import { isUpstreamCapacityRetry } from "./switchAccountContinue";

/** Dismissal is remembered per turn and warning state, not per message text:
 * retry messages change while counting down (remaining minutes, attempt number),
 * which used to bring a dismissed notice straight back. A dismissed fast-retry notice
 * does not hide the long-wait notice (with 换号继续) that follows when fast retry gives up. */
export function upstreamRetryDismissKey(progress: Pick<TurnProgress, "turnId" | "state" | "fastRetry">): string {
  return `${progress.turnId}:${progress.state}${progress.fastRetry ? ":fast" : ""}`;
}

/** Upstream warnings (model at capacity, stream retry) shown in the thread notice
 * stack like other model-service notices, instead of inside the composer. */
export function UpstreamRetryNotice({ progress, onSelectModel, onSwitchAccount }: {
  progress?: TurnProgress;
  onSelectModel?: () => void;
  /** Offered for "model at capacity" retries: branch the conversation to another account. */
  onSwitchAccount?: () => void;
}) {
  const [dismissed, setDismissed] = useState<string | null>(null);
  if (!progress || !isWarningProgress(progress)) return null;
  const key = upstreamRetryDismissKey(progress);
  if (dismissed === key) return null;
  const target = document.querySelector(".threadNoticeStack");
  if (!target) return null;
  return createPortal(<div className="errorBanner providerErrorBanner turnRecoveryBanner upstreamWarningBanner" role="status" aria-label="模型服务提示">
    <div className="errorBannerMessage"><span>{turnProgressText(progress)}</span></div>
    <div className="turnRecoveryActions">
      {onSwitchAccount && isUpstreamCapacityRetry(progress) ? <button type="button" title="从上一轮完成的回答分支到另一个账号继续" onClick={onSwitchAccount}>换号继续</button> : null}
      {onSelectModel ? <button type="button" onClick={onSelectModel}>切换模型</button> : null}
    </div>
    <button className="iconButton errorBannerDismiss" type="button" aria-label="关闭模型服务提示" onClick={() => setDismissed(key)}><X size={16} /></button>
  </div>, target);
}
