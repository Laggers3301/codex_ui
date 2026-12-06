import { X } from "./PanelIcons";
import type { AccountSwitchOffer, AccountSwitchReceipt } from "./switchAccountContinue";
import "./accountSwitch.css";

/** The error itself carries the action: one click branches from the last finished answer to
 * another usable account and sends the failed prompt there. No confirmation dialog; the
 * receipt below makes the switch visible and reversible. */
export function AccountSwitchOfferBanner({ offer, busy, onSwitch, onDismiss }: {
  offer: AccountSwitchOffer;
  busy: boolean;
  onSwitch: () => void;
  onDismiss: () => void;
}) {
  return <div className="errorBanner providerErrorBanner turnRecoveryBanner accountSwitchBanner" role="alert"
    aria-label={offer.reason === "reauth" ? "当前账号登录已失效" : "当前账号额度已用尽"}>
    <div className="errorBannerMessage"><span>{offer.message}</span></div>
    <div className="turnRecoveryActions">
      <button type="button" className="accountSwitchPrimary" disabled={busy} onClick={onSwitch}
        title="从上一轮完成的回答分支到另一个可用账号，并在那里重新发送这条提问；原会话保持不变">
        {busy ? "正在换号…" : "换号继续（保留上下文）"}
      </button>
    </div>
    <button className="iconButton errorBannerDismiss" type="button" aria-label="关闭账号提示" onClick={onDismiss}><X size={16} /></button>
  </div>;
}

export function AccountSwitchReceiptBanner({ receipt, busy, onViewSource, onUndo, onDismiss }: {
  receipt: AccountSwitchReceipt;
  busy: boolean;
  onViewSource: () => void;
  onUndo: () => void;
  onDismiss: () => void;
}) {
  return <div className="errorBanner accountSwitchReceipt" role="status" aria-label="换号继续回执">
    <div className="errorBannerMessage">
      <span>
        已换到账号 {receipt.targetLabel} 继续{receipt.sourceLabel ? `（原账号 ${receipt.sourceLabel}）` : ""}：从上一轮完成的回答分支，
        {receipt.resent ? "失败的提问已在新账号重新发送。" : "请在下方重新发送提问。"}原会话未改动。
      </span>
    </div>
    <div className="turnRecoveryActions">
      <button type="button" disabled={busy} onClick={onViewSource}>查看原会话</button>
      <button type="button" disabled={busy} onClick={onUndo} title="停止新会话里的这轮回答并删除这个分支，回到原会话，提问放回输入框">撤销</button>
    </div>
    <button className="iconButton errorBannerDismiss" type="button" aria-label="关闭回执" onClick={onDismiss}><X size={16} /></button>
  </div>;
}
