import { X } from "lucide-react";
import { desktopShortcuts } from "./desktopShortcuts";
import { usePopoverEscape } from "./usePopoverEscape";
import "./desktopUx.css";

/** Ctrl/⌘+/ : the full list of desktop shortcuts. */
export function ShortcutHelpDialog({ closing, onClose }: { closing: boolean; onClose: () => void }) {
  usePopoverEscape(true, onClose);
  return <div className={`modalBackdrop uiExitLayer${closing ? " uiClosing" : ""}`} role="presentation" aria-hidden={closing} inert={closing}
    onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="settingsDialog leaderboardDialog shortcutHelpDialog" role="dialog" aria-modal="true" aria-labelledby="shortcut-help-title">
      <div className="dialogHeader">
        <div><h2 id="shortcut-help-title">键盘快捷键</h2><p>在对话页任意位置可用；输入法组合输入时不会触发。</p></div>
        <button className="iconButton" type="button" onClick={onClose} title="关闭" aria-label="关闭快捷键说明" autoFocus><X size={18} /></button>
      </div>
      <dl className="shortcutHelpList">
        {desktopShortcuts.map(entry => <div key={entry.action}>
          <dt>{entry.label}</dt>
          <dd>{entry.keys.map(key => <kbd key={key}>{key}</kbd>)}</dd>
        </div>)}
        <div><dt>停止当前回答（无弹层时）</dt><dd><kbd>Esc</kbd></dd></div>
        <div><dt>显示或隐藏右栏</dt><dd><kbd>{desktopShortcuts[0].keys[0]}</kbd><kbd>Shift</kbd><kbd>B</kbd></dd></div>
        <div><dt>直接输入文字</dt><dd>焦点不在输入框时打字会自动进入输入框</dd></div>
      </dl>
    </section>
  </div>;
}
