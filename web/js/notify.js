// Sounds and notifications of this device. Which conversations may make noise is chosen per room
// and per friend, and kept in this browser.
import { pref, setPref } from "./prefs.js";
import { toast } from "./api.js";

/** Notes as [frequency in Hz, seconds]. Made with Web Audio, so there are no files to load. */
export const TUNES = {
  chime: { label: "Chime", up: [[660, 0.14], [880, 0.22]], down: [[880, 0.14], [587, 0.24]] },
  soft: { label: "Soft", up: [[392, 0.2], [494, 0.28]], down: [[494, 0.2], [392, 0.28]], type: "triangle" },
  drop: { label: "Drop", up: [[523, 0.07], [1046, 0.12]], down: [[1046, 0.07], [523, 0.12]] },
  tap: { label: "Tap", up: [[1200, 0.05]], down: [[700, 0.05]], type: "triangle" },
};
/** Events with their own sound: [key, title, which way the tune goes, tune until something is chosen]. */
export const SOUND_EVENTS = [
  ["join", "Someone joins the call", "up", "chime"],
  ["leave", "Someone leaves the call", "down", "chime"],
  ["message", "New message", "up", "drop"],
  ["alert", "Mention, invitation or friend request", "up", "soft"],
];
export const MAX_SOUND = 300 * 1024;

export const sounds = {
  ctx: null,
  silent: () => false, // app.js: true while deafened
  own: new Map(), // event -> decoded sound file

  /** Create or wake the audio context from a click, or the browser keeps it silent. */
  unlock() {
    this.ctx ??= new AudioContext();
    if (this.ctx.state === "suspended") this.ctx.resume();
  },

  get volume() { return pref("soundVolume", 60) / 60; },

  play(notes, { type = "sine", volume = 0.18, always = false } = {}) {
    if (!this.ctx || (!always && (this.silent() || !pref("appSounds", true)))) return;
    let t = this.ctx.currentTime + 0.01;
    for (const [freq, dur] of notes) {
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = type;
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0, t);
      gain.gain.linearRampToValueAtTime(volume * this.volume, t + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      osc.connect(gain).connect(this.ctx.destination);
      osc.start(t);
      osc.stop(t + dur + 0.02);
      t += dur * 0.75;
    }
  },

  /** Play the sound someone chose for an event: a tune, their own file, or nothing. */
  async event(key, always = false) {
    const [, , way, standard] = SOUND_EVENTS.find(([k]) => k === key);
    const chosen = pref(`sound.${key}`, standard);
    if (chosen === "none" || !this.ctx) return;
    if (chosen === "own") {
      if (!always && (this.silent() || !pref("appSounds", true))) return;
      const buffer = await this.load(key).catch(() => null);
      if (!buffer) return;
      const src = this.ctx.createBufferSource();
      const gain = this.ctx.createGain();
      gain.gain.value = Math.min(1, this.volume * 0.6);
      src.buffer = buffer;
      src.connect(gain).connect(this.ctx.destination);
      src.start(0, 0, 5); // a long file can't talk over the call
      return;
    }
    const tune = TUNES[chosen] ?? TUNES[standard];
    this.play(tune[way], { type: tune.type, always });
  },

  async load(key) {
    if (!this.own.has(key)) {
      const data = pref(`soundFile.${key}`, null);
      if (!data) return null;
      const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
      this.own.set(key, await this.ctx.decodeAudioData(bytes.buffer));
    }
    return this.own.get(key);
  },

  /** Keep a sound file for an event. Throws with a readable message when it can't be used. */
  async saveOwn(key, file) {
    if (file.size > MAX_SOUND) throw new Error("Use a sound under 300 KB");
    this.unlock();
    const bytes = new Uint8Array(await file.arrayBuffer());
    let text = "";
    for (const b of bytes) text += String.fromCharCode(b);
    await this.ctx.decodeAudioData(bytes.buffer).catch(() => { throw new Error("That file is not a sound this browser can play"); });
    if (!setPref(`soundFile.${key}`, btoa(text))) throw new Error("There is no space left in this browser for that file");
    this.own.delete(key);
  },

  disconnect() { this.play([[392, 0.18], [330, 0.18], [262, 0.35]], { type: "triangle", volume: 0.22 }); },
};

// ---------------------------------------------------------------- who may interrupt
export const LEVELS = [["all", "Every message"], ["mentions", "Only mentions"], ["none", "Nothing"]];
const levelKey = (kind, id) => `notify.${kind}.${id}`;
export const levelOf = (kind, id) => pref(levelKey(kind, id), kind === "dm" ? "all" : "mentions");
export const setLevel = (kind, id, level) => setPref(levelKey(kind, id), level);

export const notify = {
  quiet: () => false, // app.js: true on Do not disturb
  open: () => {}, // app.js: go to what the notification is about

  get supported() { return typeof Notification !== "undefined"; },
  get enabled() { return this.supported && Notification.permission === "granted" && pref("desktopNotifications", false); },

  /** Ask the browser for permission. Call from a click. */
  async enable() {
    if (!this.supported) return false;
    const ok = await Notification.requestPermission() === "granted";
    setPref("desktopNotifications", ok);
    return ok;
  },

  /**
   * Something happened that this person wants to know about. In front of them it is a short
   * message on the page, otherwise a notification of the system.
   */
  show({ sound, title, text, target, action = "Open" }) {
    if (this.quiet()) return;
    sounds.event(sound);
    const here = !document.hidden && document.hasFocus();
    if (!here && this.enabled) {
      const hide = pref("hidePreviews", false);
      try {
        const n = new Notification(hide ? "BVC" : title, {
          body: hide ? "You have a new notification" : text, tag: JSON.stringify(target ?? title), silent: true,
        });
        n.onclick = () => { window.focus(); n.close(); if (target) this.open(target); };
      } catch { /* some phones only allow this from a service worker */ }
    }
    toast(text ? `${title}${sound === "message" ? ":" : ""} ${text}` : title, false, target && { label: action, run: () => this.open(target) });
  },
};
