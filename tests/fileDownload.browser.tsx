import { useState } from "react";
import { createRoot } from "react-dom/client";
import { PreviewFileTransferActions, type BrowserFileAction } from "../src/PreviewFileTransferActions";
import { downloadBrowserFile, shareBrowserFile } from "../src/browserFileActions";
import "../src/styles.css";

function Fixture() {
  const [open, setOpen] = useState(false), [busy, setBusy] = useState<BrowserFileAction | null>(null);
  const [name, setName] = useState("报告 空格.pdf"), [error, setError] = useState("");
  async function action(kind: BrowserFileAction) {
    setOpen(false); setBusy(kind); setError("");
    try {
      const response = await fetch(`/fixture-file?name=${encodeURIComponent(name)}`);
      if (!response.ok) throw new Error(`下载失败：${response.status}`);
      const blob = await response.blob();
      if (kind === "download") downloadBrowserFile(blob, name); else await shareBrowserFile(blob, name);
    } catch (caught) { setError(String(caught)); } finally { setBusy(null); }
  }
  return <div className="imageViewer documentViewer">
    <header className="imageViewerHeader"><div className="imageViewerTitle"><strong>{name}</strong></div><div className="imageViewerHeaderActions"><div className="imageViewerActionWrap">
      <button className="imageViewerRoundButton" aria-label="文件操作" onClick={() => setOpen(value => !value)}>···</button>
      <div className={`imageViewerActionMenu${open ? " open" : ""}`} aria-hidden={!open}>
        <PreviewFileTransferActions enabled={open} busy={busy} onAction={kind => void action(kind)} />
        <button type="button" disabled={!open}>SSH 发送</button>
      </div>
    </div></div></header>
    <main className="filePreviewBody"><label>测试文件 <select aria-label="测试文件" value={name} onChange={event => setName(event.target.value)}>{["报告 空格.pdf", "draft.docx", "table.xlsx", "slides.pptx", "bundle.zip", "page.html", "image.png"].map(item => <option key={item}>{item}</option>)}</select></label><p>仅测试传输原始字节，不连接生产文件或会话。</p><p role="status">{busy ?? error}</p></main>
  </div>;
}
createRoot(document.getElementById("root")!).render(<Fixture />);
