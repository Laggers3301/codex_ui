import type { SocketMessage } from "./types";

/** Normal heartbeat deadline: a healthy but slow mobile link must not be torn down. */
const PONG_TIMEOUT_MS = 10_000;
/**
 * After the page was hidden this long (an iPhone home-screen app is suspended
 * almost immediately) or after a network change, the old TCP link is usually
 * gone while readyState still says OPEN. The server stops answering such a
 * link after 15-30 s, so a fresh connection is likely needed: give the probe a
 * short deadline instead of leaving the user on a dead socket for 10 s.
 */
const LONG_AWAY_MS = 15_000;
const WAKE_PONG_TIMEOUT_MS = 3_000;

export class CodexSocket {
  private socket: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private reconnectDelayMs = 1_000;
  private connectDeadline: number | null = null;
  private connectStartedAt = 0;
  private heartbeatTimer: number | null = null;
  private pongDeadline: number | null = null;
  private pongDeadlineAt = 0;
  private awaitingHeartbeatAt = 0;
  private hiddenAt = 0;
  private wakeListenersInstalled = false;
  private listeners = new Set<(message: SocketMessage) => void>();
  private statusListeners = new Set<(status: "connecting" | "open" | "closed") => void>();

  get isOpen(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  connect(): void {
    if (!this.wakeListenersInstalled) {
      this.wakeListenersInstalled = true;
      const wake = (event: Event) => {
        if (document.visibilityState === "hidden") {
          if (!this.hiddenAt) this.hiddenAt = Date.now();
          return;
        }
        const awayMs = this.hiddenAt ? Date.now() - this.hiddenAt : 0;
        const hiddenAt = this.hiddenAt;
        this.hiddenAt = 0;
        const suspect = awayMs >= LONG_AWAY_MS || event.type === "online";
        const socket = this.socket;
        if (socket?.readyState === WebSocket.OPEN) {
          this.probe(suspect ? WAKE_PONG_TIMEOUT_MS : PONG_TIMEOUT_MS, suspect, true);
        } else if (socket?.readyState === WebSocket.CONNECTING && suspect && hiddenAt && this.connectStartedAt <= hiddenAt) {
          // A handshake started before the app was suspended will not complete.
          this.recover(socket, true);
        } else {
          this.connect();
        }
      };
      window.addEventListener("online", wake);
      window.addEventListener("focus", wake);
      window.addEventListener("pageshow", wake);
      document.addEventListener("visibilitychange", wake);
    }
    if (this.socket?.readyState === WebSocket.OPEN || this.socket?.readyState === WebSocket.CONNECTING) {
      return;
    }

    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    this.setStatus("connecting");
    const protocol = window.location.protocol === "https:" ? "wss" : "ws";
    const socket = new WebSocket(`${protocol}://${window.location.host}/ws?agent_deltas=1`);
    this.socket = socket;
    this.clearConnectionTimers();
    this.connectStartedAt = Date.now();
    this.connectDeadline = window.setTimeout(() => { if (this.socket === socket && socket.readyState === WebSocket.CONNECTING) this.recover(socket); }, 10_000);

    socket.addEventListener("open", () => {
      if (this.socket !== socket) return;
      this.reconnectDelayMs = 1_000;
      if (this.connectDeadline !== null) window.clearTimeout(this.connectDeadline);
      this.connectDeadline = null;
      // Hidden pages skip the heartbeat; wake() probes as soon as they are visible again.
      this.heartbeatTimer = window.setInterval(() => { if (document.visibilityState !== "hidden") this.probe(); }, 15_000);
      this.setStatus("open");
    });
    socket.addEventListener("message", (event) => {
      if (this.socket !== socket) return;
      try {
        const message = JSON.parse(event.data) as SocketMessage;
        if (message.type === "transport.pong") { this.awaitingHeartbeatAt = 0; this.clearPongDeadline(); return; }
        for (const listener of this.listeners) {
          listener(message);
        }
      } catch {
        for (const listener of this.listeners) {
          listener({ type: "error", ok: false, error: "Invalid socket payload." });
        }
      }
    });
    socket.addEventListener("close", () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.clearConnectionTimers();
      this.setStatus("closed");
      this.scheduleReconnect();
    });
    socket.addEventListener("error", () => {
      if (this.socket !== socket) return;
      // Browsers do not always emit close promptly on a broken Wi-Fi route.
      // Explicitly close to start the normal reconnect path instead of requiring
      // a manual page refresh.
      this.recover(socket);
    });
  }

  private clearConnectionTimers(): void {
    if (this.connectDeadline !== null) window.clearTimeout(this.connectDeadline);
    if (this.heartbeatTimer !== null) window.clearInterval(this.heartbeatTimer);
    this.connectDeadline = this.heartbeatTimer = null;
    this.awaitingHeartbeatAt = 0;
    this.clearPongDeadline();
  }

  private clearPongDeadline(): void {
    if (this.pongDeadline !== null) window.clearTimeout(this.pongDeadline);
    this.pongDeadline = null;
    this.pongDeadlineAt = 0;
  }

  /** immediate: the user is looking at the page now, so skip the reconnect backoff. */
  private recover(socket: WebSocket, immediate = false): void {
    if (this.socket !== socket) return;
    this.socket = null; this.clearConnectionTimers();
    // A stalled browser close handshake must not block the next connection.
    try { socket.close(); } catch { /* reconnect below */ }
    this.setStatus("closed");
    if (immediate) {
      if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.connect();
    } else this.scheduleReconnect();
  }

  private probe(timeoutMs = PONG_TIMEOUT_MS, immediate = false, wake = false): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    const now = Date.now();
    if (this.awaitingHeartbeatAt) {
      const elapsed = now - this.awaitingHeartbeatAt;
      if (elapsed < timeoutMs) {
        // A ping is already in flight: only ever shorten its deadline.
        if (this.pongDeadlineAt && this.awaitingHeartbeatAt + timeoutMs < this.pongDeadlineAt) this.armPongDeadline(socket, this.awaitingHeartbeatAt + timeoutMs, immediate);
        return;
      }
      if (!wake) { this.recover(socket, immediate); return; }
      // Sent just before the app was suspended: its pong may still be queued
      // behind this wake event, so ask again instead of dropping the link.
    }
    this.awaitingHeartbeatAt = now;
    // Time out this ping on its own clock. With a 15 s heartbeat, waiting for the
    // next tick would let a half-open link found by a wake probe linger up to 25 s.
    this.armPongDeadline(socket, now + timeoutMs, immediate);
    try { socket.send(JSON.stringify({ type: "transport.ping" })); } catch { this.recover(socket, immediate); }
  }

  private armPongDeadline(socket: WebSocket, at: number, immediate: boolean): void {
    if (this.pongDeadline !== null) window.clearTimeout(this.pongDeadline);
    this.pongDeadlineAt = at;
    this.pongDeadline = window.setTimeout(() => {
      this.pongDeadline = null;
      this.pongDeadlineAt = 0;
      if (this.socket === socket && this.awaitingHeartbeatAt) this.recover(socket, immediate);
    }, Math.max(0, at - Date.now()));
  }

  send(message: Record<string, unknown>): void {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      throw new Error("WebSocket is not connected.");
    }
    this.socket.send(JSON.stringify(message));
  }

  subscribe(listener: (message: SocketMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  subscribeStatus(listener: (status: "connecting" | "open" | "closed") => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null) {
      return;
    }
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 8_000);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private setStatus(status: "connecting" | "open" | "closed"): void {
    for (const listener of this.statusListeners) {
      listener(status);
    }
  }
}

export const codexSocket = new CodexSocket();
