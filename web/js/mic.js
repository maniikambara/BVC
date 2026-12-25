// The microphone on its way out: presets and settings per microphone, the boost and voice gate
// (gate-worklet.js), recording a test, and push to talk. Nothing here is sent anywhere except the
// sound that goes to the call, and the sound only ever leaves this device after these steps.
//
// If anything goes wrong (no AudioWorklet, the audio context is not running), the call carries
// the microphone as it is. Processing is a bonus; it never decides whether you can be heard.

const read = (key, fallback) => {
  try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); } catch { return fallback; }
};
const write = (key, value) => {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode: not kept */ }
};

// ---------------------------------------------------------------- presets and settings
/** What a microphone setting looks like. `gate.mode` is "off", "auto" or "manual". */
export const STANDARD = Object.freeze({
  preset: "standard", echoCancellation: true, noiseSuppression: true, autoGainControl: true,
  boostDb: 0, gate: { mode: "off", sensitivity: 60, thresholdDb: -45 },
});

/** Each preset sets the processing switches, the boost and the gate. Anything else is "custom". */
export const PRESETS = {
  standard: { label: "Standard", note: "Echo, noise and gain on. No boost, no gate.", ...STANDARD },
  headset: { label: "Headset", note: "Microphone close to your mouth: no echo cancellation or boost needed.",
    echoCancellation: false, noiseSuppression: true, autoGainControl: true, boostDb: 0, gate: { mode: "off", sensitivity: 60, thresholdDb: -45 } },
  desk: { label: "Desk microphone", note: "Steady level, a light gate for keys and breathing.",
    echoCancellation: true, noiseSuppression: true, autoGainControl: false, boostDb: 0, gate: { mode: "auto", sensitivity: 50, thresholdDb: -45 } },
  laptop: { label: "Laptop microphone", note: "Far from your mouth: a boost of 6 dB.",
    echoCancellation: true, noiseSuppression: true, autoGainControl: true, boostDb: 6, gate: { mode: "off", sensitivity: 60, thresholdDb: -45 } },
  noisy: { label: "Noisy room", note: "A stricter gate, so fans and other people stay out.",
    echoCancellation: true, noiseSuppression: true, autoGainControl: true, boostDb: 0, gate: { mode: "auto", sensitivity: 25, thresholdDb: -45 } },
};

/** A fresh copy of a preset as settings. */
export function fromPreset(name) {
  const p = PRESETS[name] ?? PRESETS.standard;
  return { preset: name in PRESETS ? name : "standard", echoCancellation: p.echoCancellation, noiseSuppression: p.noiseSuppression,
    autoGainControl: p.autoGainControl, boostDb: p.boostDb, gate: { ...p.gate } };
}

/** Which preset these settings match, or "custom". */
export function presetOf(s) {
  const same = (p) => p.echoCancellation === s.echoCancellation && p.noiseSuppression === s.noiseSuppression
    && p.autoGainControl === s.autoGainControl && p.boostDb === s.boostDb && p.gate.mode === s.gate.mode
    && (s.gate.mode === "off" || (s.gate.mode === "auto" ? p.gate.sensitivity === s.gate.sensitivity : p.gate.thresholdDb === s.gate.thresholdDb));
  return Object.keys(PRESETS).find((k) => same(PRESETS[k])) ?? "custom";
}

const storeKey = (deviceId) => `bvc.mic.${deviceId || "default"}`;

/** The saved settings of one microphone. A new one starts from the older global switches, if any. */
export function loadSettings(deviceId) {
  const saved = read(storeKey(deviceId), null);
  const base = fromPreset("standard");
  if (saved) return { ...base, ...saved, gate: { ...base.gate, ...saved.gate } };
  const legacy = ["echoCancellation", "noiseSuppression", "autoGainControl"].filter((k) => read(`bvc.${k}`, null) !== null);
  for (const k of legacy) base[k] = read(`bvc.${k}`, true);
  if (legacy.length) base.preset = presetOf(base);
  return base;
}

export const saveSettings = (deviceId, s) => write(storeKey(deviceId), s);

/** What getUserMedia gets asked for. */
export const constraintsOf = (s) => ({
  echoCancellation: s.echoCancellation, noiseSuppression: s.noiseSuppression, autoGainControl: s.autoGainControl,
});

export const workletConfig = (s) => ({
  mode: s.gate.mode, sensitivity: s.gate.sensitivity, thresholdDb: s.gate.thresholdDb, boostDb: s.boostDb, holdMs: 250,
});

// ---------------------------------------------------------------- the chain: microphone, boost and gate, out
const loaded = new WeakMap(); // AudioContext -> Promise of the loaded worklet

export const workletSupported = () => typeof AudioWorkletNode !== "undefined" && typeof AudioContext !== "undefined";

export function loadGate(ctx) {
  if (!loaded.has(ctx)) loaded.set(ctx, ctx.audioWorklet.addModule(new URL("./gate-worklet.js", import.meta.url)));
  return loaded.get(ctx);
}

export class MicChain {
  constructor(ctx, raw, settings) {
    this.raw = raw;
    this.src = ctx.createMediaStreamSource(new MediaStream([raw]));
    this.node = new AudioWorkletNode(ctx, "bvc-gate", {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: "explicit",
      processorOptions: { config: workletConfig(settings) },
    });
    this.dest = ctx.createMediaStreamDestination();
    this.src.connect(this.node);
    this.node.connect(this.dest);
    this.track = this.dest.stream.getAudioTracks()[0];
    this.onreport = null; // ({ level, open, threshold, noise, clipped }) about 20 times a second
    this.node.port.onmessage = (e) => this.onreport?.(e.data);
    this.update(settings);
  }

  update(settings) { this.node.port.postMessage({ type: "config", config: workletConfig(settings) }); }

  close() {
    this.node.port.onmessage = null;
    this.src.disconnect();
    this.node.disconnect();
    this.track.stop();
  }
}

/** The microphone that is in the call, and which settings it uses. app.js fills in the hooks. */
export const mic = {
  context: () => null, // the AudioContext, once a click has created it
  onroute: () => {}, // called when the track that should be sent changes
  deviceId: null,
  settings: loadSettings(null),
  chains: new Map(), // raw track -> MicChain
  ready: false,

  /** Load the gate. Call after a click, when the audio context exists. */
  async prepare() {
    const ctx = this.context();
    if (this.ready || !ctx || !workletSupported()) return this.ready;
    try {
      await loadGate(ctx);
      this.ready = true;
      ctx.addEventListener("statechange", () => this.onroute());
    } catch (e) {
      console.warn("voice gate unavailable, sending the microphone as it is", e);
    }
    this.onroute();
    return this.ready;
  },

  /** Switch to another microphone's settings. */
  useDevice(deviceId) {
    this.deviceId = deviceId;
    this.settings = loadSettings(deviceId);
    this.update();
  },

  /** The settings changed: keep them for this microphone and tell the chains. */
  change(settings) {
    this.settings = { ...settings, preset: presetOf(settings) };
    saveSettings(this.deviceId, this.settings);
    this.update();
    return this.settings;
  },

  update() { for (const chain of this.chains.values()) chain.update(this.settings); },

  /** The track to send for the microphone `raw`: the processed one, or `raw` itself when that can't be done. */
  outgoing(raw) {
    const ctx = this.context();
    for (const [track, chain] of this.chains) { // forget microphones that were closed
      if (track.readyState === "ended") { chain.close(); this.chains.delete(track); }
    }
    if (!raw || !this.ready || !ctx || ctx.state !== "running") return raw;
    let chain = this.chains.get(raw);
    if (!chain) {
      try {
        chain = new MicChain(ctx, raw, this.settings);
      } catch (e) {
        console.warn("microphone chain failed", e);
        return raw;
      }
      this.chains.set(raw, chain);
    }
    return chain.track;
  },

  /** A separate chain for the settings dialog: the same sound as would be sent, and a level to show. */
  monitor(raw, settings = this.settings) {
    const ctx = this.context();
    if (!raw || !this.ready || !ctx) return null;
    const probe = raw.clone();
    probe.enabled = true; // a muted microphone still shows what it hears
    const chain = new MicChain(ctx, probe, settings);
    const stop = () => { chain.close(); probe.stop(); };
    return { chain, stop };
  },
};

/** Record `ms` of a track. Resolves to a Blob, or null when this browser can't record. */
export function recordTrack(track, ms) {
  if (typeof MediaRecorder === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    const recorder = new MediaRecorder(new MediaStream([track]));
    const parts = [];
    recorder.ondataavailable = (e) => e.data.size && parts.push(e.data);
    recorder.onstop = () => resolve(new Blob(parts, { type: recorder.mimeType }));
    recorder.start();
    setTimeout(() => recorder.state !== "inactive" && recorder.stop(), ms);
  });
}

// ---------------------------------------------------------------- push to talk
export const PTT_DEFAULT = Object.freeze({ mode: "off", code: "KeyT", ctrl: false, alt: false, shift: false, delay: 250, sounds: true });

export const loadPtt = () => ({ ...PTT_DEFAULT, ...read("bvc.ptt", {}) });
export const savePtt = (cfg) => write("bvc.ptt", cfg);

/** A readable name for a key: "Ctrl+Shift+T". */
export function describeKey({ code, ctrl, alt, shift }) {
  const base = code.replace(/^Key/, "").replace(/^Digit/, "").replace(/^Numpad/, "Num ").replace("Backquote", "`")
    .replace("Space", "Space").replace("Arrow", "Arrow ");
  return [ctrl && "Ctrl", alt && "Alt", shift && "Shift", base].filter(Boolean).join("+");
}

/**
 * The state of push to talk. Modes: "off", "hold" (talk while the key is down) and "toggle" (each press
 * switches talking on or off). `onchange(open)` is called when talking starts or stops.
 */
export class PushToTalk {
  constructor(config, onchange) {
    this.cfg = config;
    this.onchange = onchange;
    this.open = false;
    this.timer = 0;
  }

  get active() { return this.cfg.mode !== "off"; }

  /** True when the microphone may transmit as far as push to talk is concerned. */
  get transmitting() { return !this.active || this.open; }

  setConfig(config) {
    clearTimeout(this.timer);
    this.cfg = config;
    this.set(false);
  }

  matches(e) {
    return e.code === this.cfg.code && e.ctrlKey === this.cfg.ctrl && e.altKey === this.cfg.alt && e.shiftKey === this.cfg.shift;
  }

  press() {
    clearTimeout(this.timer);
    this.set(this.cfg.mode === "toggle" ? !this.open : true);
  }

  release() {
    if (this.cfg.mode !== "hold") return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.set(false), this.cfg.delay); // a little longer, so word ends are not cut
  }

  /** Returns true when the key was ours, so the caller can stop it from doing anything else. */
  keydown(e) {
    if (!this.active || !this.matches(e)) return false;
    if (!e.repeat) this.press();
    return true;
  }

  keyup(e) {
    if (this.cfg.mode !== "hold" || e.code !== this.cfg.code) return false;
    this.release();
    return true;
  }

  /** The window lost focus: the key-up will never arrive. */
  releaseAll() {
    clearTimeout(this.timer);
    if (this.cfg.mode === "hold") this.set(false);
  }

  set(open) {
    if (open === this.open) return;
    this.open = open;
    this.onchange(open);
  }
}
