// How good the connection is, measured on this device every few seconds, and what to do about it.
// Only the level (1 to 4) is told to the room. The report is for people to copy themselves and
// holds no addresses, names or login data.
import { api, h, toast } from "./api.js";
import { ICON } from "./icons.js";
import { sheet } from "./social.js";
import { pref } from "./prefs.js";

export const LEVEL_NAMES = ["Measuring", "Poor", "Fair", "Good", "Excellent"];

/** 4 excellent, 3 good, 2 fair, 1 poor, 0 not known yet. Loss in percent, the others in ms. */
export function levelFor({ rtt, loss, jitter }) {
  if (rtt == null) return 0;
  const over = (r, l, j) => rtt > r || loss > l || (jitter ?? 0) > j;
  return over(400, 8, 80) ? 1 : over(200, 3, 40) ? 2 : over(100, 1, 20) ? 3 : 4;
}

export function paintSignal(el, level, name = "") {
  el.innerHTML = ICON.signal;
  el.dataset.level = level;
  const text = `${name ? `${name}'s connection` : "Your connection"}: ${LEVEL_NAMES[level].toLowerCase()}`;
  el.title = text;
  el.setAttribute("aria-label", text);
}

export const quality = {
  client: () => null, // app.js: the SfuClient in use
  onlevel: () => {},
  onvideo: () => {}, // (mid, { width, height, fps, kbps })
  onslow: () => {}, // this computer can't keep up with encoding
  now: { rtt: null, loss: 0, jitter: null },
  level: 0,
  timer: 0,
  last: new Map(), // stat id -> earlier numbers
  slow: 0,
  reconnects: 0,
  sfu: null, // "own" or "cloudflare"

  start() {
    clearInterval(this.timer);
    this.timer = setInterval(() => this.measure().catch((e) => console.warn("stats", e)), 3000);
  },

  reset() { this.last.clear(); this.now = { rtt: null, loss: 0, jitter: null }; },

  async measure() {
    const pc = this.client()?.pc;
    if (!pc || pc.iceConnectionState === "closed") return;
    const stats = [...(await pc.getStats()).values()];
    const byId = new Map(stats.map((s) => [s.id, s]));
    let lost = 0, received = 0, sentLoss = 0, jitter = null, pair = null, cpu = false, out = 0, inn = 0;
    for (const s of stats) {
      if (s.type === "candidate-pair" && s.nominated && s.state === "succeeded" && (!pair || s.bytesSent > pair.bytesSent)) pair = s;
      if (s.type === "remote-inbound-rtp") sentLoss = Math.max(sentLoss, (s.fractionLost ?? 0) * 100);
      if (s.type !== "inbound-rtp" && s.type !== "outbound-rtp") continue;
      const before = this.last.get(s.id);
      const bytes = s.bytesReceived ?? s.bytesSent ?? 0;
      const seconds = before ? (s.timestamp - before.at) / 1000 : 0;
      const kbps = seconds > 0 ? Math.max(0, Math.round((bytes - before.bytes) * 8 / 1000 / seconds)) : 0;
      this.last.set(s.id, { at: s.timestamp, bytes, lost: s.packetsLost ?? 0, packets: s.packetsReceived ?? 0 });
      if (s.type === "inbound-rtp") {
        inn += kbps;
        if (s.kind === "audio" && before) {
          lost += Math.max(0, (s.packetsLost ?? 0) - before.lost);
          received += Math.max(0, (s.packetsReceived ?? 0) - before.packets);
          if (s.jitter != null) jitter = Math.max(jitter ?? 0, s.jitter * 1000);
        }
      } else {
        out += kbps;
        if (s.kind === "video" && s.qualityLimitationReason === "cpu") cpu = true;
      }
      if (s.kind === "video") {
        this.onvideo(s.mid, { width: s.frameWidth, height: s.frameHeight, fps: Math.round(s.framesPerSecond ?? 0), kbps, codec: byId.get(s.codecId)?.mimeType?.split("/")[1] });
      }
    }
    const gotLoss = lost + received > 0 ? (lost / (lost + received)) * 100 : 0;
    this.now = {
      rtt: pair?.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) : null,
      loss: Math.round(Math.max(gotLoss, sentLoss) * 10) / 10,
      jitter: jitter == null ? null : Math.round(jitter), in: inn, out,
      route: pair && byId.get(pair.localCandidateId)?.candidateType === "relay" ? "Through a relay" : pair ? "Direct" : null,
      protocol: pair && byId.get(pair.localCandidateId)?.protocol,
      canSend: pair?.availableOutgoingBitrate ? Math.round(pair.availableOutgoingBitrate / 1000) : null,
    };
    const level = levelFor(this.now);
    if (level !== this.level) { this.level = level; this.onlevel(level); }
    this.slow = cpu ? this.slow + 1 : 0;
    if (this.slow === 5) this.onslow(); // about 15 seconds in a row
    this.paint?.();
  },

  rows() {
    const n = this.now;
    const show = (v, unit) => (v == null ? "Not measured yet" : `${v} ${unit}`);
    return [
      ["Connection", LEVEL_NAMES[this.level]],
      ["Round trip (ping)", show(n.rtt, "ms")],
      ["Lost packets", n.rtt == null ? "Not measured yet" : `${n.loss}%`],
      ["Jitter", n.jitter == null ? "Needs someone else's sound" : `${n.jitter} ms`],
      ["Receiving", show(n.in, "kbps")],
      ["Sending", show(n.out, "kbps")],
      ["Room to send", show(n.canSend, "kbps")],
      ["Route", n.route ? `${n.route}, ${(n.protocol ?? "udp").toUpperCase()}` : "Not measured yet"],
      ["Media server", this.sfu === "own" ? "Your own SFU" : this.sfu === "cloudflare" ? "Cloudflare" : "Not connected"],
      ["Reconnects in this call", String(this.reconnects)],
    ];
  },

  advice() {
    const { rtt, loss, jitter } = this.now;
    if (rtt == null) return "Measuring takes a few seconds.";
    if (this.level >= 3) return "Everything looks fine.";
    if (loss > 3) return "Packets are getting lost. A cable or a spot closer to the router helps most.";
    if ((jitter ?? 0) > 40) return "The connection is uneven. Pause downloads, or turn on Save data in the settings.";
    return "The way to the server is long. A VPN or a phone hotspot can cause this.";
  },

  open() {
    const { dialog, body } = sheet("Connection");
    const list = h("dl", { className: "facts" });
    const advice = h("p", { className: "muted" });
    this.paint = () => {
      list.replaceChildren(...this.rows().map(([k, v]) => h("div", {}, h("dt", {}, k), h("dd", {}, v))));
      advice.textContent = this.advice();
    };
    this.paint();
    dialog.addEventListener("close", () => { this.paint = null; });
    body.append(advice, list, h("button", { type: "button", className: "ghost", onclick: async () => {
      try { await navigator.clipboard.writeText(await this.report()); toast("Report copied. It holds no names, addresses or passwords"); } catch { toast("Copying is not allowed here", true); }
    } }, "Copy report"));
  },

  async report() {
    const answer = async () => { const t = performance.now(); await api("GET", "/auth/me", undefined, 5000); return `${Math.round(performance.now() - t)} ms`; };
    const browser = navigator.userAgentData?.brands?.map((b) => `${b.brand} ${b.version}`).join(", ") ?? navigator.userAgent;
    return [
      "BVC connection report",
      `Time: ${new Date().toISOString()}`,
      `Browser: ${browser}`,
      `System: ${navigator.userAgentData?.platform ?? navigator.platform}`,
      `Processor threads: ${navigator.hardwareConcurrency ?? "unknown"}`,
      `Server answers in: ${await answer().catch(() => "no answer")}`,
      ...this.rows().map(([k, v]) => `${k}: ${v}`),
      `Save data: ${pref("saveData", false) ? "on" : "off"}, performance mode: ${pref("lowCpu", false) ? "on" : "off"}`,
    ].join("\n");
  },
};
