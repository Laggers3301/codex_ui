import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import "./confirmDialog.css";

export interface ConfirmOptions {
  title: string;
  message?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Destructive action: red confirm button, and Cancel gets the initial focus. */
  danger?: boolean;
}

const CLOSE_MS = 220;

/** In-app replacement for window.confirm, styled with the existing .modalScrim/.confirmDialog rules. */
export function ConfirmDialog({ options, closing = false, onAnswer }: { options: ConfirmOptions; closing?: boolean; onAnswer(ok: boolean): void }) {
  const titleId = useId();
  const messageId = useId();
  useEffect(() => {
    if (closing) return;
    // Capture phase: Escape answers this question instead of also closing the panel below it.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onAnswer(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [closing, onAnswer]);
  const content = <div className={`modalScrim appConfirmScrim${closing ? " uiClosing" : ""}`} role="presentation" aria-hidden={closing}
    onMouseDown={(event) => { if (event.target === event.currentTarget && !closing) onAnswer(false); }}>
    <section className="confirmDialog appConfirmDialog" role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={options.message ? messageId : undefined}>
      <h2 id={titleId}>{options.title}</h2>
      {options.message ? <p id={messageId}>{options.message}</p> : null}
      <div className="dialogActions">
        <button className="iconTextButton" type="button" autoFocus={options.danger} disabled={closing} onClick={() => onAnswer(false)}>{options.cancelLabel ?? "取消"}</button>
        <button className={`iconTextButton ${options.danger ? "danger" : "primary"}`} type="button" autoFocus={!options.danger} disabled={closing} onClick={() => onAnswer(true)}>{options.confirmLabel ?? "确定"}</button>
      </div>
    </section>
  </div>;
  return typeof document === "undefined" ? content : createPortal(content, document.body);
}

interface PendingConfirm extends ConfirmOptions {
  resolve(ok: boolean): void;
}

/**
 * Promise-based confirmation: `if (!(await confirm({ title: "…" }))) return;`.
 * Render the returned element once in the component that asks.
 */
export function useConfirmDialog(): [(options: ConfirmOptions) => Promise<boolean>, ReactNode] {
  const [shown, setShown] = useState<PendingConfirm | null>(null);
  const [closing, setClosing] = useState(false);
  const pendingRef = useRef<PendingConfirm | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const clearCloseTimer = () => {
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = null;
  };
  const answer = useCallback((ok: boolean) => {
    const pending = pendingRef.current;
    if (!pending) return;
    pendingRef.current = null;
    pending.resolve(ok);
    setClosing(true);
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setShown(null);
      setClosing(false);
    }, CLOSE_MS);
  }, []);
  const confirm = useCallback((options: ConfirmOptions) => new Promise<boolean>((resolve) => {
    // A newer question supersedes one that was never answered.
    pendingRef.current?.resolve(false);
    clearCloseTimer();
    const next = { ...options, resolve };
    pendingRef.current = next;
    setClosing(false);
    setShown(next);
  }), []);
  useEffect(() => () => {
    clearCloseTimer();
    pendingRef.current?.resolve(false);
    pendingRef.current = null;
  }, []);
  return [confirm, shown ? <ConfirmDialog options={shown} closing={closing} onAnswer={answer} /> : null];
}
