import { tr } from "@/i18n";
export type ServerMessage = { event: string; data: any };

type Listener = (msg: ServerMessage) => void;

const WS_MIN = 1000;
const WS_MAX = 30000;
const WS_STALL = 60000;
const WS_STALL_CHECK = 5000;

class EventSocket {
  private ws: WebSocket | null = null;
  private listeners = new Set<Listener>();
  private attempts = 0;
  private retryTimer: number | undefined;
  private stallTimer: number | undefined;
  private lastAt = 0;
  private allow = true;
  private bound = false;
  private banner: (text: string | null) => void = () => {};

  onBanner(fn: (text: string | null) => void) {
    this.banner = fn;
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private emit(msg: ServerMessage) {
    for (const fn of this.listeners) {
      try {
        fn(msg);
      } catch (err) {
        console.error("ws listener failed", err);
      }
    }
  }

  private delay() {
    const base = Math.min(WS_MAX, WS_MIN * 2 ** this.attempts);
    return base * (1 + Math.random() * 0.2);
  }

  connect() {
    if (!this.allow) return;
    this.teardown();
    this.bindLifecycle();
    const demo = (window as any).__demoSocket;
    const ws: WebSocket =
      typeof demo === "function" ? demo() : new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws/events`);
    this.ws = ws;
    this.lastAt = Date.now();

    ws.onopen = () => {
      this.attempts = 0;
      this.banner(null);
      this.startStallWatch();
    };
    ws.onmessage = (ev: MessageEvent) => {
      this.lastAt = Date.now();
      let parsed: ServerMessage | null = null;
      try {
        parsed = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (parsed && typeof parsed.event === "string") this.emit(parsed);
    };
    ws.onclose = () => {
      this.stopStallWatch();
      if (this.allow) {
        this.attempts += 1;
        if (this.attempts >= 3) this.banner(tr("连接中断，正在重连（第 {0} 次）…", this.attempts));
        this.retryTimer = window.setTimeout(() => this.connect(), this.delay());
      }
    };
    ws.onerror = () => {
      /* onclose 会接手 */
    };
  }

  private bindLifecycle() {
    if (this.bound) return;
    this.bound = true;
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && this.ws?.readyState !== WebSocket.OPEN) {
        this.attempts = 0;
        this.connect();
      }
    });
  }

  private startStallWatch() {
    this.stopStallWatch();
    this.stallTimer = window.setInterval(() => {
      if (Date.now() - this.lastAt > WS_STALL) {
        this.banner(tr("连接无响应，正在重建…"));
        this.connect();
      }
    }, WS_STALL_CHECK);
  }

  private stopStallWatch() {
    if (this.stallTimer) window.clearInterval(this.stallTimer);
    this.stallTimer = undefined;
  }

  private teardown() {
    if (this.retryTimer) window.clearTimeout(this.retryTimer);
    this.stopStallWatch();
    if (this.ws) {
      try {
        this.ws.onclose = null;
        this.ws.close();
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
  }

  reconnectNow() {
    this.attempts = 0;
    this.connect();
  }

  stop() {
    this.allow = false;
    this.teardown();
  }
}

export const events = new EventSocket();
