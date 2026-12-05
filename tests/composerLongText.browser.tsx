import { useState } from "react";
import { createRoot } from "react-dom/client";
import { MarkdownComposerEditor } from "../src/App";
import { ComposerLongText } from "../src/ComposerLongText";
import "../src/styles.css";

function Harness() {
  const [scope, setScope] = useState("alice:thread-a");
  const [drafts, setDrafts] = useState<Record<string, string>>({ "alice:thread-a": "现有草稿" });
  const [submitted, setSubmitted] = useState<string[]>([]);
  const [disabled, setDisabled] = useState(false);
  const value = drafts[scope] ?? "";
  const change = (next: string) => setDrafts(current => ({ ...current, [scope]: next }));
  const submit = () => setSubmitted(current => [...current, value]);
  Object.assign(window, { changeLongTextScope: setScope, disableLongText: setDisabled });
  return <main>
    <output data-testid="value" hidden>{JSON.stringify(value)}</output>
    <output data-testid="submitted" hidden>{JSON.stringify(submitted)}</output>
    <section className="conversation" style={{ position: "relative", width: "100%", minHeight: "100dvh" }}>
      <div className="composer" style={{ position: "absolute", bottom: 12, left: 12, right: 12 }}>
        <div className="composerBody">
          <MarkdownComposerEditor value={value} onChange={change} onSubmit={submit} placeholder="随心输入" />
          <div className="composerControlRow">
            <div className="composerTools">
              <button className="v2ComposerPlus" type="button">+</button>
              <button className="iconTextButton v2ContextStatusButton v2FastModeButton" type="button">上下文 --</button>
              <button className="iconTextButton v2FastModeButton" type="button">Fast Off</button>
              <div className="groupedModelPicker"><button className="polishedSelectTrigger" type="button"><span>GPT-6.1 Sol</span></button></div>
            </div>
            <div className="composerSendActions">
              <ComposerLongText key={scope} userId={scope.split(":")[0]} value={value} onChange={change} disabled={disabled} />
              <div className="voiceInput"><button className="voiceButton" type="button" aria-label="语音输入">🎙</button></div>
              <button className="sendButton" type="button" onClick={submit} aria-label="发送">↑</button>
            </div>
          </div>
        </div>
      </div>
    </section>
  </main>;
}
createRoot(document.getElementById("root")!).render(<Harness />);
