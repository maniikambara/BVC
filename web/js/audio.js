// Volume of each person, master volume and deafen. All of it is local to this device: nothing is
// sent to the server or to the other people, so it never changes what anyone else hears.
//
// Levels go from 0 to 200 % per person and are remembered by account (user id), so a new name or a
// new session keeps them. "Mute for me" and deafen last until the page closes, so nobody stays
// silenced by accident.
//
// Sound plays through the audio element up to 100 %. Web Audio takes over only when it is needed:
// for more than 100 %, for the left and right balance, and on iPhones, where the element's own
// volume can't be set.
// The element then stays attached but muted, because Chrome only delivers a remote stream to Web
// Audio that way.

const STORE = "bvc.volume";
const MASTER = "bvc.master";
const BALANCE = "bvc.balance";
/** What is left of a shared screen's sound while someone talks, when that is switched on. */
const DUCKED = 0.35;
const read = (key, fallback) => {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
};
const write = (key, value) => {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode: not kept */ }
};

export const mixer = {
  /** app.js sets these: the AudioContext (null until a click creates it), and what the page can do. */
  context: () => null,
  elementVolumeWorks: true,
  speakerAllowsWebAudio: () => true,
  /** Volume from before this module existed, for a person's shared screen: a level from 0 to 100, or undefined. */
  legacyLevel: () => undefined,

  channels: new Set(),
  muted: new Set(), // keys muted for me, until the page closes
  levels: read(STORE, {}),
  master: Math.min(100, Math.max(0, read(MASTER, 100))), // percent
  balances: read(BALANCE, {}), // key -> -100 (left) to 100 (right)
  deafened: false,
  ducked: false, // someone is talking, and shared screens are turned down for it
  voiceOnly: false, // shared screens make no sound
  out: null, // the shared output gain every Web Audio channel plays through
  listeners: new Set(),

  output() {
    const ctx = this.context();
    if (!ctx) return null;
    if (!this.out || this.out.context !== ctx) {
      this.out = ctx.createGain();
      this.out.connect(ctx.destination);
      ctx.addEventListener("statechange", () => this.refresh());
    }
    return this.out;
  },

  refresh() { this.channels.forEach((c) => c.apply()); },
  changed() { this.listeners.forEach((f) => f()); },

  setMaster(percent) {
    this.master = Math.min(100, Math.max(0, Math.round(percent)));
    write(MASTER, this.master);
    this.refresh();
    this.changed();
  },

  setDeafened(on) {
    this.deafened = on;
    this.refresh();
    this.changed();
  },

  setDucked(on) {
    if (this.ducked === on) return;
    this.ducked = on;
    this.channels.forEach((c) => c.kind === "share" && c.apply());
  },

  setVoiceOnly(on) { this.voiceOnly = on; this.refresh(); },

  /** Spread voices from left to right, in the order of `keys`. An empty list puts them back. */
  spread(keys) {
    for (const c of this.channels) {
      const i = c.kind === "voice" ? keys.indexOf(c.key) : -1;
      c.place = i < 0 || keys.length < 2 ? 0 : (i / (keys.length - 1)) * 140 - 70;
      c.apply();
    }
  },

  rememberBalance(key, balance) {
    if (!balance) delete this.balances[key]; else this.balances[key] = balance;
    write(BALANCE, this.balances);
  },

  remember(key, level) {
    if (level === 100) delete this.levels[key]; else this.levels[key] = level;
    write(STORE, this.levels);
  },

  /** One person's voice ("voice") or screen audio ("share") on the audio element `el`. */
  channel(person, kind, el) {
    const ch = new Channel(person, kind, el);
    this.channels.add(ch);
    return ch;
  },
};

export class Channel {
  constructor(person, kind, el) {
    this.person = person; // { userId, name }, kept current by the caller
    this.kind = kind;
    this.el = el;
    this.key = `u${person.userId}${kind === "voice" ? "" : "#share"}`;
    this.level = mixer.levels[this.key] ?? mixer.legacyLevel(person.name, kind) ?? 100;
    this.muted = mixer.muted.has(this.key);
    this.balance = mixer.balances[this.key] ?? 0;
    this.place = 0; // from mixer.spread
    this.stream = null;
    this.src = null;
    this.gain = this.panner = null;
    this.onchange = null;
  }

  get hasAudio() { return !!this.stream; }

  /** The linear volume this channel should have right now. */
  get volume() {
    if (mixer.deafened || this.muted || (this.kind === "share" && mixer.voiceOnly)) return 0;
    const ducked = this.kind === "share" && mixer.ducked ? DUCKED : 1;
    return (this.level / 100) * (mixer.master / 100) * ducked;
  }

  /** -1 (left) to 1 (right). A balance someone set themselves wins over the automatic place. */
  get pan() { return (this.balance || this.place) / 100; }

  setStream(stream) {
    this.src?.disconnect();
    this.src = null;
    this.stream = stream;
    this.el.srcObject = stream;
    if (stream) this.el.play().catch(() => {});
    this.apply();
  }

  clear() { this.setStream(null); }

  setLevel(level) {
    this.level = level;
    if (this.muted && level > 0) this.setMuted(false);
    this.apply();
  }

  setBalance(balance) {
    this.balance = balance;
    this.apply();
  }

  setMuted(muted) {
    this.muted = muted;
    if (muted) mixer.muted.add(this.key); else mixer.muted.delete(this.key);
    this.apply();
  }

  apply() {
    const v = this.volume;
    const ctx = mixer.context();
    const web = !!ctx && ctx.state === "running" && mixer.speakerAllowsWebAudio()
      && (v > 1 || this.pan !== 0 || !mixer.elementVolumeWorks);
    if (this.stream && ctx && !this.src) {
      const out = mixer.output();
      this.gain ??= ctx.createGain();
      this.panner ??= ctx.createStereoPanner?.() ?? null;
      if (this.panner) this.gain.connect(this.panner).connect(out);
      else this.gain.connect(out);
      this.src = ctx.createMediaStreamSource(this.stream);
      this.src.connect(this.gain);
    }
    this.gain?.gain.setTargetAtTime(web ? v : 0, ctx.currentTime, 0.03);
    this.panner?.pan.setTargetAtTime(this.pan, ctx.currentTime, 0.03);
    this.el.muted = web || v === 0;
    this.el.volume = Math.min(1, v);
    this.onchange?.();
  }

  dispose() {
    this.clear();
    this.gain?.disconnect();
    this.panner?.disconnect();
    mixer.channels.delete(this);
    if (volumePopover.channel === this) volumePopover.close(false);
  }
}

/** The small panel next to a tile's speaker button. One instance serves every tile. */
export const volumePopover = {
  button: null,
  channel: null,
  icons: { vol: "", volOff: "" },
  $: (id) => document.getElementById(id),
  get isOpen() { return !this.$("vol-pop").classList.contains("hidden"); },

  toggle(button, channel) {
    if (this.isOpen && this.channel === channel) this.close();
    else this.show(button, channel);
  },

  show(button, channel) {
    this.close(false);
    this.button = button;
    this.channel = channel;
    button.setAttribute("aria-expanded", "true");
    this.$("vol-title").textContent = channel.kind === "voice" ? channel.person.name : `${channel.person.name}'s screen audio`;
    this.paint();
    this.$("vol-pop").classList.remove("hidden");
    this.place();
    this.$("vol-range").focus();
  },

  close(returnFocus = true) {
    if (!this.button) return;
    this.$("vol-pop").classList.add("hidden");
    this.button.setAttribute("aria-expanded", "false");
    if (returnFocus) this.button.focus();
    this.button = this.channel = null;
  },

  paint() {
    const ch = this.channel;
    if (!ch) return;
    const $ = (id) => this.$(id);
    $("vol-range").value = ch.level;
    $("vol-range").style.setProperty("--value", `${ch.level / 2}%`);
    $("vol-range").setAttribute("aria-valuetext", ch.muted ? "Muted for me" : `${ch.level}%`);
    $("vol-value").textContent = ch.muted ? "Muted" : `${ch.level}%`;
    $("vol-mute").innerHTML = ch.muted || ch.level === 0 ? this.icons.volOff : this.icons.vol;
    $("vol-mute").classList.toggle("off", ch.muted);
    $("vol-mute").setAttribute("aria-pressed", String(ch.muted));
    const label = ch.muted ? "Unmute for me" : "Mute for me";
    $("vol-mute").title = label;
    $("vol-mute").setAttribute("aria-label", label);
    $("vol-hint").textContent = mixer.deafened ? "You are deafened, so you hear nobody"
      : ch.level > 100 ? "Above 100% can sound distorted" : "";
    $("vol-balance").value = ch.balance;
    const side = ch.balance === 0 ? "Middle" : `${Math.abs(ch.balance)}% ${ch.balance < 0 ? "left" : "right"}`;
    $("vol-side").textContent = side;
    $("vol-balance").setAttribute("aria-valuetext", side);
    $("vol-balance").disabled = !mixer.speakerAllowsWebAudio();
    $("vol-reset").classList.toggle("hidden", ch.level === 100 && ch.balance === 0);
  },

  /** Next to the tile's button on wide screens; the stylesheet makes it a bottom sheet on phones. */
  place() {
    const pop = this.$("vol-pop");
    pop.style.left = pop.style.top = "";
    if (!matchMedia("(min-width: 761px)").matches) return;
    const r = this.button.getBoundingClientRect();
    const left = Math.min(Math.max(8, r.right - pop.offsetWidth), innerWidth - pop.offsetWidth - 8);
    let top = r.bottom + 8;
    if (top + pop.offsetHeight > innerHeight - 8) top = Math.max(8, r.top - pop.offsetHeight - 8);
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
  },

  init(icons) {
    this.icons = icons;
    const $ = (id) => this.$(id);
    $("vol-range").oninput = (e) => { this.channel?.setLevel(+e.target.value); this.paint(); };
    $("vol-range").onchange = () => { if (this.channel) mixer.remember(this.channel.key, this.channel.level); };
    $("vol-balance").oninput = (e) => { this.channel?.setBalance(+e.target.value); this.paint(); };
    $("vol-balance").onchange = () => { if (this.channel) mixer.rememberBalance(this.channel.key, this.channel.balance); };
    $("vol-mute").onclick = () => { this.channel?.setMuted(!this.channel.muted); this.paint(); };
    $("vol-reset").onclick = () => {
      if (!this.channel) return;
      this.channel.setLevel(100);
      this.channel.setBalance(0);
      mixer.remember(this.channel.key, 100);
      mixer.rememberBalance(this.channel.key, 0);
      this.paint();
      $("vol-range").focus();
    };
    document.addEventListener("pointerdown", (e) => {
      if (this.isOpen && !e.target.closest("#vol-pop, .tile-vol, .menu")) this.close(false);
    });
    window.addEventListener("resize", () => this.isOpen && this.place());
  },
};
