import { useEffect, useMemo, useState } from "react";
import "./stallContinue.css";
import { turnProgressText, type TurnProgress } from "./turnProgress";

/** The server's watchdog reports a silent turn after 2 minutes; the offer starts there too. */
export const stallHintAfterMs = 120_000;

/**
 * Minutes a running turn has been silent when “中断并继续” applies: the server reports no
 * progress, no tool is running (server phase or a live tool row) and it is at least 2 minutes.
 * `silentSince` is the local time the silence started (receipt time minus the reported silence).
 */
export function stallSilentMinutes(progress: TurnProgress | undefined, toolRunning: boolean, silentSince: number, now = Date.now()): number | null {
  if (!progress || progress.state !== "no_progress" || progress.phase === "tool_running" || toolRunning) return null;
  const silentMs = now - silentSince;
  return silentMs >= stallHintAfterMs ? Math.floor(silentMs / 60_000) : null;
}

/** The composer's run notice: the plain progress text, or the silence with “中断并继续”. */
export function ComposerRunNotice({ progress, toolRunning, pending, onContinue }: {
  progress: TurnProgress | undefined;
  toolRunning: boolean;
  pending: boolean;
  onContinue: () => void;
}) {
  // Each server message is a new object: its receipt time anchors the silence on this clock.
  const silentSince = useMemo(() => Date.now() - (progress?.silentForMs ?? 0), [progress]);
  const [now, setNow] = useState(() => Date.now());
  const watching = progress?.state === "no_progress";
  useEffect(() => {
    if (!watching) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [watching, progress]);
  const minutes = stallSilentMinutes(progress, toolRunning, silentSince, Math.max(now, silentSince));
  if (minutes === null) return <>{turnProgressText(progress)}</>;
  return (
    <span className="composerStallNotice">
      <span>已静默 {minutes} 分钟，没有新的输出</span>
      <button className="composerStallContinue" type="button" disabled={pending} onClick={onContinue}
        title="中断这一轮，并在当前会话接着执行；已完成的步骤会保留">
        {pending ? "正在中断…" : "中断并继续"}
      </button>
    </span>
  );
}
