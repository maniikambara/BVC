// The live connection to the server (/api/events): messages, friends and notifications.
// It stays open in the lobby and during calls, and comes back by itself.
import { API_BASE } from "./api.js";

const IDLE_AFTER = 5 * 60_000;

export const live = {
  sock: null,
  on: false,
  wait: 1000,
  timer: 0,
  heard: 0,
  handlers: new Map(), // type -> Set of functions
  idle: false,
  touched: Date.now(),
  busy: () => false, // app.js: someone in a call is not idle

  /** Run `fn` for messages of this type. Returns a function that stops it. "open" fires on every (re)connect. */
  listen(type, fn) {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type).add(fn);
    return () => this.handlers.get(type).delete(fn);
  },

  emit(type, msg) {
    for (const fn of [...(this.handlers.get(type) ?? [])]) {
      try { fn(msg); } catch (e) { console.error(`live ${type}`, e); }
    }
  },

  send(msg) {
    if (this.sock?.readyState === WebSocket.OPEN) this.sock.send(JSON.stringify(msg));
  },

  start() {
    if (this.on) return;
    this.on = true;
    this.connect();
  },

  stop() {
    this.on = false;
    clearTimeout(this.timer);
    this.sock?.close();
    this.sock = null;
  },

  connect() {
    clearTimeout(this.timer);
    const url = new URL(`${API_BASE || location.origin}/api/events`);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const sock = new WebSocket(url);
    this.sock = sock;
    this.heard = Date.now();
    sock.onopen = () => {
      this.wait = 1000;
      if (this.idle) this.send({ type: "idle", idle: true });
      this.emit("open");
    };
    sock.onmessage = (e) => {
      this.heard = Date.now();
      const msg = JSON.parse(e.data);
      this.emit(msg.type, msg);
    };
    sock.onclose = () => {
      if (this.sock !== sock || !this.on) return;
      this.emit("closed");
      // A little random, so everyone doesn't come back at the same moment after a restart.
      this.timer = setTimeout(() => this.connect(), this.wait * (0.7 + Math.random() * 0.6));
      this.wait = Math.min(this.wait * 2, 30000);
    };
  },

  /** Every 20 s: notice a dead connection, and whether the person is away. */
  tick() {
    if (!this.on) return;
    if (this.sock?.readyState === WebSocket.OPEN) {
      if (Date.now() - this.heard > 70_000) return this.sock.close();
      this.send({ type: "ping" });
    }
    const idle = !this.busy() && Date.now() - this.touched > IDLE_AFTER;
    if (idle !== this.idle) this.setIdle(idle);
  },

  setIdle(idle) {
    this.idle = idle;
    this.send({ type: "idle", idle });
  },

  touch() {
    this.touched = Date.now();
    if (this.idle) this.setIdle(false);
  },
};

setInterval(() => live.tick(), 20_000);
for (const type of ["pointerdown", "keydown", "wheel", "pointermove"]) {
  window.addEventListener(type, () => live.touch(), { passive: true, capture: true });
}
window.addEventListener("online", () => {
  if (live.on && live.sock?.readyState !== WebSocket.OPEN) { live.wait = 1000; live.connect(); }
});
