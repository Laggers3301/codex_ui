import { useEffect, useRef, useState } from "react";
import { canCreateWebMember, type CreatedWebMember } from "../shared/memberManagement";
import { createWebMember, suggestMemberUsername } from "./api";
import { AccountUpdateIndicator } from "./AccountUpdateIndicator";
import { UsersRound } from "lucide-react";
import { MemberDeleteContent } from "./MemberDelete";
import "./memberCreate.css";

export function MemberCreateButton({ userId, open, onClick }: { userId: string; open: boolean; onClick: () => void }) {
  if (!canCreateWebMember(userId)) return null;
  return <button className="memberCreateButton" type="button" data-mobile-sidebar-dismiss="true" onClick={onClick} aria-label="用户管理" title="管理员：创建或删除网页用户">
    <span className="v2MenuIcon"><UsersRound size={14} /></span><span>用户管理</span>
    <AccountUpdateIndicator userId={userId} menuOpen={open} target="members" />
  </button>;
}

export function MemberCreateDialog({ closing, onClose, onDeleted = () => {} }: { closing: boolean; onClose: () => void; onDeleted?: (username: string) => void }) {
  const [tab, setTab] = useState<"create" | "delete">("create");
  const [name, setName] = useState("");
  const [username, setUsername] = useState("");
  const [manualUsername, setManualUsername] = useState(false);
  const [suggesting, setSuggesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedWebMember | null>(null);
  const savingRef = useRef(false);
  useEffect(() => {
    if (tab !== "create" || !name.trim() || manualUsername || created) return;
    const controller = new AbortController();
    setSuggesting(true);
    const timer = window.setTimeout(() => {
      void suggestMemberUsername(name.trim(), controller.signal).then(({ data }) => {
        if (!controller.signal.aborted) { setUsername(data.username); setError(null); }
      }).catch(cause => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "账号生成失败，请手动填写。");
      }).finally(() => { if (!controller.signal.aborted) setSuggesting(false); });
    }, 250);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [name, manualUsername, created, tab]);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault(); event.stopPropagation();
      if (!savingRef.current) onClose();
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [onClose]);

  async function submit() {
    if (savingRef.current || !name.trim() || !username.trim() || suggesting || created) return;
    savingRef.current = true; setSaving(true); setError(null);
    try { setCreated((await createWebMember(name.trim(), username.trim())).data); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "用户创建未完成，请重试。"); }
    finally { savingRef.current = false; setSaving(false); }
  }
  return <div className={`modalBackdrop uiExitLayer${closing ? " uiClosing" : ""}`} role="presentation" aria-hidden={closing} inert={closing}
    onMouseDown={event => { if (event.target === event.currentTarget && !saving) onClose(); }}>
    <section className="settingsDialog memberCreateDialog" role="dialog" aria-modal="true" aria-labelledby="member-create-title">
      <div className="dialogHeader"><h2 id="member-create-title">用户管理</h2>
        <button className="iconButton" type="button" title="关闭" aria-label="关闭用户管理" onClick={onClose} disabled={saving}>×</button></div>
      <div className="memberManagementTabs" role="tablist" aria-label="用户管理功能">
        <button type="button" role="tab" aria-selected={tab === "create"} disabled={saving} onClick={() => { setSuggesting(false); setTab("create"); }}>创建用户</button>
        <button type="button" role="tab" aria-selected={tab === "delete"} disabled={saving} onClick={() => { setSuggesting(false); setTab("delete"); }}>删除用户</button>
      </div>
      {tab === "delete" ? <MemberDeleteContent onClose={onClose} onDeleted={onDeleted}
        onBusyChange={busy => { savingRef.current = busy; setSaving(busy); }} /> : created ? <div className="memberCreateResult" role="status">
        <p><strong>用户已创建。</strong></p>
        <dl><div><dt>中文姓名</dt><dd>{created.displayName}</dd></div><div><dt>登录账号</dt><dd>{created.username}</dd></div><div><dt>初始密码</dt><dd>{created.initialPassword}</dd></div></dl>
        <p>现在即可登录，中文姓名会用于排行榜。登录后可修改密码。</p>
        <div className="dialogActions"><button className="iconTextButton primary" type="button" onClick={onClose}>完成</button></div>
      </div> : <form onSubmit={event => { event.preventDefault(); void submit(); }}>
        <div className="memberCreateFields">
          <label htmlFor="member-create-name">中文姓名<input id="member-create-name" autoFocus autoComplete="off" maxLength={40} required value={name} disabled={saving}
            placeholder="请输入用户姓名" onChange={event => { setName(event.target.value); setUsername(""); setManualUsername(false); setSuggesting(false); setError(null); }} /></label>
          <label htmlFor="member-create-username">登录账号<input id="member-create-username" autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={64} required value={username} disabled={saving}
            placeholder={suggesting ? "正在生成拼音缩写…" : "自动生成，可调整"} onChange={event => { setUsername(event.target.value); setManualUsername(true); setSuggesting(false); setError(null); }} /></label>
          <p>账号默认使用姓名的拼音首字母缩写，初始密码为 <strong>ls</strong>。</p>
          {error ? <p className="memberCreateError" role="alert">{error}</p> : null}
        </div>
        <div className="dialogActions"><button className="iconTextButton" type="button" onClick={onClose} disabled={saving}>取消</button>
          <button className="iconTextButton primary" type="submit" disabled={saving || suggesting || !name.trim() || !username.trim()}>{saving ? "创建中…" : "创建用户"}</button></div>
      </form>}
    </section>
  </div>;
}
