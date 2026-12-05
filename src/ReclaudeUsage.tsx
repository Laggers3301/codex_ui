import { useCallback, useEffect, useRef, useState } from "react";
import { readReclaudeUsage } from "./api";
import { reclaudeWindowActive, remainingTime, type ReclaudeUsageStatus } from "../shared/reclaudeUsage";
import { ReclaudeQuotaDetails } from "./reclaudeQuota";

export function useReclaudeUsage(scope: string) {
  const [snapshot,setSnapshot]=useState<{scope:string;data:ReclaudeUsageStatus}|null>(null);
  const scopeRef=useRef(scope),revision=useRef(0);
  scopeRef.current=scope;
  const receive=useCallback((data:ReclaudeUsageStatus)=>{
    revision.current++;
    setSnapshot({scope:scopeRef.current,data});
  },[]);
  useEffect(()=>{
    let disposed=false,inFlight=false,lastReadAt=0,hasAccounts=true;const controller=new AbortController();
    revision.current++;
    // Share one reader across the page. The server deduplicates explicitly
    // enabled private native /usage queries and caches them for five minutes.
    // Native /usage is cached server-side for five minutes and Claude turns push
    // runtime/reclaudeUsage over the socket, so a slow poll is enough.
    const read=async(force=false)=>{
      if(document.visibilityState==="hidden"||inFlight)return;
      if(!force&&Date.now()-lastReadAt<15_000)return;
      inFlight=true;lastReadAt=Date.now();const startedAtRevision=revision.current;
      try {
        const result=await readReclaudeUsage(controller.signal);
        hasAccounts=Array.isArray(result.data?.accounts)&&result.data.accounts.length>0;
        if(!disposed&&startedAtRevision===revision.current)setSnapshot({scope,data:result.data});
      } catch { /* Keep the last observation; a read failure is not zero usage. */ }
      finally { inFlight=false; }
    };
    const wake=()=>void read();
    const authenticated=()=>void read(true);
    void read(true);const timer=window.setInterval(()=>{if(hasAccounts)void read();},120_000);
    document.addEventListener("visibilitychange",wake);
    window.addEventListener("focus",wake);
    window.addEventListener("reclaude-authenticated",authenticated);
    return()=>{disposed=true;controller.abort();clearInterval(timer);document.removeEventListener("visibilitychange",wake);window.removeEventListener("focus",wake);window.removeEventListener("reclaude-authenticated",authenticated);};
  },[scope]);
  return {status:snapshot?.scope===scope?snapshot.data:null,receive};
}
export function ReclaudeUsage({model,status}:{model:string;status:ReclaudeUsageStatus|null}) {
  const [expanded,setExpanded]=useState(false);
  if(!status)return null;
  const account=status.accounts.find(row=>row.orgId===model.split("@")[1]);
  const window=account?.windows.find(row=>row.kind==="seven_day"&&reclaudeWindowActive(row));
  return <aside className="reclaudeUsage" aria-label="ReClaude 用量">
    <button type="button" onClick={()=>setExpanded(!expanded)} aria-expanded={expanded}>
      <span>ReClaude {account?.state==="disabled"?"已停用":window?`周用量 ${window.percent}%`:"周用量待更新"}</span>
      <span>Claude 本小时 {status.creations.used}/{status.creations.limit}</span>
    </button>
    {expanded?<div role="status">
      {account?<ReclaudeQuotaDetails account={account} cacheError={status.cacheError}/>:null}
      <p>全部 Claude 账号共用每小时 {status.creations.limit} 次额度，仅新建 Claude 会话、fork Claude 会话和迁入 Claude 计数。Codex 新建、fork 和迁入 Codex 不占此额度。{status.creations.remaining?`Claude 还剩 ${status.creations.remaining} 次。`:`Claude 额度还需等待 ${remainingTime(status.creations.retryAfterSeconds)}。`}</p>
    </div>:null}
  </aside>;
}
