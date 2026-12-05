import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "./PanelIcons";
import { currentEntryScript, watchForNewVersion } from "./newVersionCheck";
import "./newVersionNotice.css";

/** Unobtrusive "new version" pill: appears once a newer build is deployed; clicking it reloads. */
export function NewVersionNotice() {
  // The entry this tab runs, or the newer one the user chose not to load yet.
  const [baseline, setBaseline] = useState<string | null>(() => import.meta.env.DEV || typeof document === "undefined" ? null : currentEntryScript(document));
  const [latest, setLatest] = useState<string | null>(null);
  useEffect(() => {
    if (!baseline) return;
    return watchForNewVersion({ currentEntry: baseline, onNewVersion: setLatest });
  }, [baseline]);
  if (!latest || latest === baseline || typeof document === "undefined") return null;
  return createPortal(<div className="newVersionNotice" role="status">
    <button type="button" className="newVersionNoticeReload" title="刷新页面以载入新版本；未发送的输入请先发送或复制" onClick={() => window.location.reload()}>
      <span className="newVersionNoticeDot" aria-hidden="true" />有新版本，点击刷新
    </button>
    <button type="button" className="newVersionNoticeDismiss" aria-label="暂不刷新" title="暂不刷新" onClick={() => { setBaseline(latest); setLatest(null); }}><X size={14} /></button>
  </div>, document.body);
}
