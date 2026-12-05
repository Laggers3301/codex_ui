import { useEffect, useRef, useState } from "react";
import type { ManagedWebMember } from "../shared/memberManagement";
import { deleteWebMember, listManagedWebMembers } from "./api";

export function MemberDeleteContent({ onClose, onBusyChange, onDeleted }: {
  onClose: () => void;
  onBusyChange: (busy: boolean) => void;
  onDeleted: (username: string) => void;
}) {
  const [members, setMembers] = useState<ManagedWebMember[]>([]);
  const [username, setUsername] = useState("");
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [confirmationUsername, setConfirmationUsername] = useState("");
  const [busy, setBusy] = useState(false);
  const [deleted, setDeleted] = useState<ManagedWebMember | null>(null);
  const busyRef = useRef(false);
  const selected = members.find(member => member.username === username);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setError(null);
    void listManagedWebMembers(controller.signal).then(({ data }) => {
      if (!controller.signal.aborted) setMembers(data);
    }).catch(cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "用户列表读取失败。");
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [retry]);

  async function remove() {
    if (!selected?.canDelete || !confirming || confirmationUsername !== selected.username || busyRef.current) return;
    busyRef.current = true; setBusy(true); onBusyChange(true); setError(null);
    try {
      const { data } = await deleteWebMember(selected.username, confirmationUsername);
      setDeleted(selected); setConfirming(false); setConfirmationUsername(""); setUsername("");
      setMembers(current => current.filter(member => member.username !== data.username));
      onDeleted(data.username);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "删除未完成，请重试。"); }
    finally { busyRef.current = false; setBusy(false); onBusyChange(false); }
  }

  if (deleted) return <div className="memberCreateResult" role="status">
    <p><strong>{deleted.displayName || deleted.username}（{deleted.username}）已删除。</strong></p>
    <p>该账号已停用，当前周期和总榜均不再显示。历史对话和用量记录保留。</p>
    <div className="dialogActions"><button className="iconTextButton" type="button" onClick={() => setDeleted(null)}>返回用户列表</button>
      <button className="iconTextButton primary" type="button" onClick={onClose}>完成</button></div>
  </div>;

  return <div className="memberDeleteContent" role="tabpanel" aria-label="删除用户">
    <div className="memberCreateFields">
      <label htmlFor="member-delete-user">选择用户<select id="member-delete-user" value={username} disabled={loading || busy || confirming}
        onChange={event => { setUsername(event.target.value); setConfirmationUsername(""); setError(null); }}>
        <option value="">{loading ? "正在读取用户…" : "请选择需要删除的用户"}</option>
        {members.map(member => <option key={member.username} value={member.username} disabled={!member.canDelete}>
          {member.displayName || "未登记姓名"}（{member.username}）{member.canDelete ? "" : " · 不可删除"}
        </option>)}
      </select></label>
      {confirming && selected ? <div className="memberDeleteConfirmation">
        <p>确认删除 <strong>{selected.displayName || selected.username}（{selected.username}）</strong>？</p>
        <label htmlFor="member-delete-confirmation">输入登录账号 {selected.username} 确认
          <input id="member-delete-confirmation" autoFocus autoComplete="off" autoCapitalize="none" spellCheck={false} value={confirmationUsername}
            disabled={busy} onChange={event => setConfirmationUsername(event.target.value)} />
        </label>
      </div> : null}
      <p>删除后停用登录，并从当前周期和总榜移除；历史对话和用量记录保留。当前登录账号及系统管理员不可删除。</p>
      {error ? <p className="memberCreateError" role="alert">{error}</p> : null}
    </div>
    <div className="dialogActions">
      {error && !members.length ? <button className="iconTextButton" type="button" onClick={() => setRetry(value => value + 1)}>重新读取</button> : null}
      <button className="iconTextButton" type="button" onClick={() => { if (confirming) { setConfirming(false); setConfirmationUsername(""); } else onClose(); }} disabled={busy}>取消</button>
      <button className="iconTextButton memberDeleteAction" type="button" disabled={loading || busy || !selected?.canDelete || confirming && confirmationUsername !== selected.username}
        onClick={() => { if (confirming) void remove(); else { setConfirmationUsername(""); setConfirming(true); } }}>{busy ? "删除中…" : confirming ? "确认删除" : "删除用户"}</button>
    </div>
  </div>;
}
