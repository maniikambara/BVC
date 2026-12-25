// The settings dialog. Preferences live in this browser (prefs.js) and never leave the device; the
// profile and the account are kept on the server.
import { $, api, ask, h, iconButton, setAvatar, toast } from "./api.js";
import { mixer } from "./audio.js";
import { ACTIONS, conflict, hotkey, resetHotkeys, setHotkey } from "./hotkeys.js";
import { ICON } from "./icons.js";
import { PRESETS, describeKey, fromPreset, mic, recordTrack } from "./mic.js";
import { SOUND_EVENTS, TUNES, notify, sounds } from "./notify.js";
import { pref, setPref } from "./prefs.js";
import { cropPicture } from "./profile.js";
import { profileCard, social } from "./social.js";

const ACCENTS = [["", "Indigo"], ["blue", "Blue"], ["teal", "Teal"], ["green", "Green"], ["orange", "Orange"], ["pink", "Pink"], ["red", "Red"]];
const THEMES = [["system", "Match my device"], ["dark", "Dark"], ["light", "Light"], ["amoled", "Black"], ["midnight", "Midnight"], ["ocean", "Ocean"]];
const SIZES = [["small", "Small"], ["", "Medium"], ["large", "Large"]];

let host = null;
let meterStop = null;

/** Show the saved appearance. boot.js does the same before the first paint. */
export function applyAppearance() {
  const root = document.documentElement;
  root.dataset.accent = pref("accent", "");
  root.dataset.size = pref("textSize", "");
  root.dataset.motion = pref("reduceMotion", false) ? "reduce" : "";
  root.dataset.effects = pref("reduceEffects", false) || pref("lowCpu", false) ? "reduced" : "";
}

/** The picture behind the lobby and the call, if there is one. */
export function applyBackground() {
  const picture = pref("background", null);
  document.body.style.setProperty("--picture", picture ? `url("${picture}")` : "none");
  document.body.classList.toggle("has-background", !!picture);
}

/** `hooks` is what the page offers the dialog: see app.js. */
export function initSettings(hooks) {
  host = hooks;
  applyAppearance();
  $("settings").addEventListener("close", () => { meterStop?.(); meterStop = null; stopCapture?.(); });
  $("settings").addEventListener("click", (e) => { if (e.target === $("settings")) $("settings").close(); }); // the backdrop
}

export function openSettings(section = "profile") {
  const dialog = $("settings");
  dialog.replaceChildren(build(section));
  dialog.showModal();
}

// ---------------------------------------------------------------- building blocks
const row = (title, help, control) => h("div", { className: "setting" },
  h("div", { className: "setting-text" }, h("strong", {}, title), help && h("span", { className: "muted small" }, help)), control);

function toggle(key, fallback, after) {
  const input = h("input", { type: "checkbox", checked: pref(key, fallback), className: "switch" });
  input.onchange = () => { setPref(key, input.checked); after?.(input.checked); host.prefChanged?.(key); };
  return input;
}

function choices(name, options, current, onpick) {
  const groups = { theme: "Theme", accent: "Accent colour", size: "Text size", gate: "Voice gate", ptt: "Push to talk mode", profileAccent: "Profile colour", chat: "Messages" };
  const box = h("div", { className: "choices", role: "radiogroup" });
  box.setAttribute("aria-label", groups[name]);
  const swatches = /accent/i.test(name);
  for (const [value, label] of options) {
    const swatch = swatches && h("span", { className: "swatch" });
    if (swatch) swatch.dataset.accent = value;
    const b = h("button", { type: "button", role: "radio", className: "choice", title: label, ariaLabel: label }, swatch || label);
    b.setAttribute("aria-checked", String(value === current));
    b.onclick = () => {
      for (const o of box.children) o.setAttribute("aria-checked", String(o === b));
      onpick(value);
    };
    box.append(b);
  }
  return box;
}

/** A choice from a list, saved as a preference. */
function select(key, label, options, fallback, after) {
  const el = h("select", { ariaLabel: label }, ...options.map(([value, text]) => h("option", { value: JSON.stringify(value) }, text)));
  el.value = JSON.stringify(pref(key, fallback));
  el.onchange = () => { setPref(key, JSON.parse(el.value)); after?.(); host.prefChanged?.(key); };
  return el;
}

/** Wait for the next key press, for a shortcut. Resolves to the key, or null after Escape. */
let stopCapture = null;
function captureKey() {
  stopCapture?.();
  return new Promise((resolve) => {
    const onkey = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (/^(Shift|Control|Alt|Meta)(Left|Right)$/.test(e.code)) return; // wait for the key that goes with it
      stopCapture(e.code === "Escape" ? null : { code: e.code, ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey });
    };
    stopCapture = (key = null) => { document.removeEventListener("keydown", onkey, true); stopCapture = null; resolve(key); };
    document.addEventListener("keydown", onkey, true);
  });
}

// ---------------------------------------------------------------- profile
function profilePanel() {
  const account = () => host.account();
  const face = h("span", { className: "profile-avatar", ariaHidden: "true" });
  const preview = h("div");
  const now = () => ({ name: name.value.trim() || account().displayName, bio: bio.value.trim(), accent });
  let accent = account().accent;
  // The card others see, following what is typed.
  const paint = () => {
    const p = now();
    setAvatar(face, { name: p.name, userId: account().id, avatar: account().avatar });
    preview.replaceChildren(profileCard({ ...p, status: account().status }, face));
    remove.hidden = !account().avatar;
    save.disabled = p.name === account().displayName && p.bio === account().bio && p.accent === account().accent;
  };

  const file = h("input", { type: "file", accept: "image/jpeg,image/png,image/webp", hidden: true });
  const change = h("button", { type: "button", className: "ghost" }, "Change picture");
  const remove = h("button", { type: "button", className: "ghost" }, "Remove picture");
  change.onclick = () => file.click();
  file.onchange = async () => {
    const picked = file.files[0];
    file.value = "";
    if (!picked) return;
    const blob = await cropPicture(picked);
    if (!blob) return;
    change.disabled = true;
    try {
      const { avatar } = await api("PUT", "/me/avatar", blob, 30000);
      host.setAccount({ ...account(), avatar });
      paint();
      toast("Picture updated");
    } catch (e) {
      toast(e.message, true);
    } finally {
      change.disabled = false;
    }
  };
  remove.onclick = async () => {
    try {
      await api("DELETE", "/me/avatar");
      host.setAccount({ ...account(), avatar: null });
      paint();
      toast("Picture removed");
    } catch (e) {
      toast(e.message, true);
    }
  };

  const name = h("input", { value: account().displayName, maxLength: 32, required: true, autocomplete: "nickname", id: "profile-name" });
  const bio = h("textarea", { value: account().bio, maxLength: 190, rows: 3, id: "profile-bio" });
  const left = h("span", { className: "muted small" });
  const save = h("button", { type: "submit", className: "primary compact" }, "Save profile");
  name.oninput = paint;
  bio.oninput = () => { left.textContent = `${190 - [...bio.value].length} characters left`; paint(); };
  const form = h("form", { className: "join-form" },
    h("label", { htmlFor: "profile-name" }, "Display name", name),
    h("label", { htmlFor: "profile-bio" }, "About you", bio, left),
    row("Profile colour", "The band on your card.", choices("profileAccent", ACCENTS, accent, (v) => { accent = v; paint(); })),
    h("div", { className: "row" }, save));
  form.onsubmit = async (e) => {
    e.preventDefault();
    save.disabled = true;
    try {
      const p = now();
      const { user } = await api("PATCH", "/me", { displayName: p.name, bio: p.bio, accent: p.accent });
      host.setAccount({ ...account(), ...user });
      name.value = user.displayName;
      toast("Profile saved");
    } catch (err) {
      toast(err.message, true);
    }
    paint();
  };

  paint();
  return h("div", { className: "panel" },
    preview,
    h("div", { className: "row" }, change, remove, file),
    form);
}

// ---------------------------------------------------------------- account
function accountPanel() {
  const box = h("div", { className: "panel" });
  const account = host.account();
  const code = h("code", { className: "friend-code" }, account.friendCode);
  const copy = h("button", { type: "button", className: "ghost", onclick: async () => {
    try { await navigator.clipboard.writeText(account.friendCode); toast("Friend code copied"); } catch { toast("Copying is not allowed here. Select the code instead", true); }
  } }, "Copy code");

  const current = h("input", { type: "password", autocomplete: "current-password", required: true, maxLength: 128, id: "pw-now" });
  const next = h("input", { type: "password", autocomplete: "new-password", required: true, minLength: 8, maxLength: 128, id: "pw-new" });
  const change = h("button", { type: "submit", className: "primary compact" }, "Change password");
  const problem = h("p", { className: "error", role: "alert" });
  const form = h("form", { className: "join-form" },
    h("input", { type: "email", value: account.email, autocomplete: "username", hidden: true, readOnly: true }), // for password managers
    h("label", { htmlFor: "pw-now" }, "Current password", current),
    h("label", { htmlFor: "pw-new" }, "New password, at least 8 characters", next), problem, h("div", { className: "row" }, change));
  form.onsubmit = async (e) => {
    e.preventDefault();
    change.disabled = true;
    problem.textContent = "";
    try {
      await api("POST", "/me/password", { current: current.value, password: next.value });
      form.reset();
      toast("Password changed. Your other devices were logged out");
      drawSessions();
    } catch (err) { problem.textContent = err.message; } finally { change.disabled = false; }
  };

  const list = h("ul", { className: "friend-list" });
  const others = h("button", { type: "button", className: "ghost", onclick: async () => {
    try { await api("DELETE", "/me/sessions"); toast("Every other device was logged out"); } catch (e) { toast(e.message, true); }
    drawSessions();
  } }, "Log out every other device");
  const drawSessions = async () => {
    try {
      const all = (await api("GET", "/me/sessions")).sessions;
      others.hidden = all.length < 2;
      list.replaceChildren(...all.map((s) => h("li", { className: "friend" },
        h("span", { className: "friend-text" }, h("span", { className: "friend-name" }, deviceName(s.userAgent) + (s.current ? " (this device)" : "")),
          h("span", { className: "friend-where" }, `${s.ip ? `Address ${s.ip}, l` : "L"}ast used ${new Date(s.lastSeenAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`)),
        !s.current && h("button", { type: "button", className: "ghost small", ariaLabel: `Log out ${deviceName(s.userAgent)}`, onclick: async () => {
          try { await api("DELETE", `/me/sessions/${s.id}`); } catch (e) { toast(e.message, true); }
          drawSessions();
        } }, "Log out"))));
    } catch (e) { list.replaceChildren(h("li", { className: "error" }, e.message)); }
  };
  list.append(h("li", { className: "muted small" }, "Loading…"));

  const blocked = h("ul", { className: "friend-list" });
  const drawBlocked = () => blocked.replaceChildren(...(social.blocked.length ? social.blocked.map((p) => h("li", { className: "friend" },
    h("span", { className: "friend-text" }, p.name),
    h("button", { type: "button", className: "ghost small", ariaLabel: `Unblock ${p.name}`, onclick: async () => {
      try { await api("DELETE", `/blocks/${p.userId}`); await social.loadFriends(); drawBlocked(); } catch (e) { toast(e.message, true); }
    } }, "Unblock"))) : [h("li", { className: "muted small" }, "You haven't blocked anyone.")]));

  const remove = h("button", { type: "button", className: "ghost danger-item", onclick: async () => {
    const password = await ask({ title: "Delete your account?", text: "Your profile, friends, messages and files are deleted at once. This can't be undone. Enter your password to confirm.",
      ok: "Delete my account", danger: true, input: { type: "password", autocomplete: "current-password", ariaLabel: "Your password", maxLength: 128 }, keepSpaces: true });
    if (!password) return;
    try {
      await api("POST", "/me/delete", { password });
      location.assign("/");
    } catch (e) { toast(e.message, true); }
  } }, "Delete my account");

  drawSessions();
  drawBlocked();
  box.append(
    h("p", { className: "muted small" }, `You log in with ${account.email}. Only admins can change it.`),
    h("h3", {}, "Friend code"), h("div", { className: "code-row" }, h("div", {}, code, h("span", { className: "muted small" }, "Friends can find you with it.")), copy),
    h("h3", {}, "Password"), form,
    h("h3", {}, "Where you are logged in"), list, h("div", { className: "row" }, others),
    h("h3", {}, "Blocked people"), blocked,
    h("h3", {}, "Delete account"), h("div", { className: "row" }, remove));
  return box;
}

/** "Chrome on Windows", from what the browser said about itself at login. */
function deviceName(agent = "") {
  const app = /BVC/i.test(agent) ? "BVC app" : /Edg\//.test(agent) ? "Edge" : /OPR\//.test(agent) ? "Opera" : /Firefox\//.test(agent) ? "Firefox" : /Chrome\//.test(agent) ? "Chrome" : /Safari\//.test(agent) ? "Safari" : "A browser";
  const system = /Android/.test(agent) ? "Android" : /iPhone|iPad/.test(agent) ? "iOS" : /Windows/.test(agent) ? "Windows" : /Mac OS/.test(agent) ? "macOS" : /Linux/.test(agent) ? "Linux" : "";
  return system ? `${app} on ${system}` : app;
}

// ---------------------------------------------------------------- audio
/** A level (rms) as a position on the meter: -60 dB is the left end, 0 dB the right end. */
const meterPercent = (rms) => Math.round(Math.min(100, Math.max(0, ((20 * Math.log10(Math.max(rms, 1e-6)) + 60) / 60) * 100)));

/** Plain level bar, for browsers without the voice gate. */
function simpleMeter(bar) {
  const track = host.micTrack();
  const ctx = host.context();
  if (!track || !ctx) return null;
  const probe = track.clone();
  probe.enabled = true;
  const src = ctx.createMediaStreamSource(new MediaStream([probe]));
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  src.connect(analyser);
  const buf = new Float32Array(analyser.fftSize);
  let frame = 0;
  const tick = () => {
    analyser.getFloatTimeDomainData(buf);
    bar.set(Math.sqrt(buf.reduce((s, v) => s + v * v, 0) / buf.length));
    frame = requestAnimationFrame(tick);
  };
  tick();
  return { track: probe, stop: () => { cancelAnimationFrame(frame); src.disconnect(); probe.stop(); } };
}

/** The meter: level, the gate's threshold, and whether the gate is open. */
function meterBar() {
  const fill = h("div", { className: "meter-fill" });
  const mark = h("div", { className: "meter-mark hidden", ariaHidden: "true" });
  const el = h("div", { className: "meter", role: "meter", ariaLabel: "Microphone level" }, fill, mark);
  el.setAttribute("aria-valuemin", "0");
  el.setAttribute("aria-valuemax", "100");
  const state = h("span", { className: "muted small meter-state" });
  return {
    el, state,
    set(level) {
      const p = meterPercent(level);
      el.style.setProperty("--level", `${p}%`);
      el.setAttribute("aria-valuenow", String(p));
    },
    gate(open, threshold) {
      mark.classList.toggle("hidden", !threshold);
      if (threshold) mark.style.left = `${meterPercent(threshold)}%`;
      el.classList.toggle("closed", !open);
    },
  };
}

function audioPanel() {
  const master = h("input", { type: "range", min: 0, max: 100, step: 5, value: mixer.master, ariaLabel: "Output volume" });
  const masterValue = h("span", { className: "setting-value" });
  const paintMaster = () => {
    masterValue.textContent = `${mixer.master}%`;
    master.style.setProperty("--value", `${mixer.master}%`);
  };
  master.oninput = () => { mixer.setMaster(+master.value); paintMaster(); };
  paintMaster();

  return h("div", { className: "panel" },
    h("h3", {}, "Listening"),
    row("Output volume", "Everyone you hear. Set each person's level on their tile.", h("div", { className: "slider-row" }, master, masterValue)),
    row("Deafen also mutes my microphone",
      "Deafen stops all sound coming in, muting stops sound going out. Turn this on to do both at once.",
      toggle("deafenMutesMic", false)),
    row("Turn shared screens down while someone talks", "Voices stay clear over a game or a film.", toggle("duck", false)),
    row("Only voices", "Shared screens make no sound here.", toggle("voiceOnly", false)),
    row("Voices from where the tiles are", "People on the left of the screen are heard from the left. Best with headphones.", toggle("spatial", false)),
    microphoneSection(),
    pushToTalkSection(),
    h("h3", {}, "Muted"),
    row("Warn me when I talk while muted", "Shows a message when you speak with the microphone off. Analysed on this device only.", toggle("mutedWarning", true)));
}

/** A labelled slider that shows its value. `format` turns the number into text. */
function slider(label, min, max, step, value, format, oninput) {
  const input = h("input", { type: "range", min, max, step, value, ariaLabel: label });
  const out = h("span", { className: "setting-value" });
  const paint = () => {
    out.textContent = format(+input.value);
    input.style.setProperty("--value", `${((input.value - min) / (max - min)) * 100}%`);
  };
  input.oninput = () => { paint(); oninput(+input.value); };
  paint();
  return h("div", { className: "slider-row" }, input, out);
}

// ---------------------------------------------------------------- audio: microphone
function microphoneSection() {
  const box = h("div", { className: "panel mic-section" });
  const meter = meterBar();
  const clipping = h("span", { className: "small error-text hidden", role: "status" }, "Too loud: lower the boost");
  const test = h("button", { type: "button", className: "ghost" }, "Test microphone");
  let monitor = null; // the settings' own chain: what the others would hear
  let plain = null;

  const stop = () => { monitor?.stop(); plain?.stop(); monitor = plain = null; };
  meterStop?.();
  meterStop = stop;

  const start = async () => {
    await host.prepareMic();
    if (!box.isConnected) return; // the tab was left meanwhile
    stop();
    monitor = mic.monitor(host.micTrack());
    if (monitor) {
      let clipAt = 0;
      monitor.chain.onreport = ({ level, open, threshold, clipped }) => {
        meter.set(level);
        meter.gate(open, mic.settings.gate.mode === "off" ? 0 : threshold);
        meter.state.textContent = mic.settings.gate.mode === "off" ? "Gate off: everything is sent" : open ? "Gate open: you are heard" : "Gate closed: nothing is sent";
        if (clipped) clipAt = performance.now();
        clipping.classList.toggle("hidden", !clipAt || performance.now() - clipAt > 1500);
      };
    } else {
      plain = simpleMeter(meter);
      meter.state.textContent = plain ? "Voice gate and boost are not available in this browser" : "No microphone is open. Allow the microphone and reopen the settings";
    }
    test.disabled = !monitor && !plain;
  };

  test.onclick = async () => {
    const track = monitor?.chain.track ?? plain?.track;
    if (!track) return;
    test.disabled = true;
    test.textContent = "Recording: speak now…";
    const clip = await recordTrack(track, 4000);
    if (clip) {
      test.textContent = "Playing back…";
      await host.playBack(clip);
    } else {
      toast("This browser can't record a test", true);
    }
    test.textContent = "Test microphone";
    test.disabled = false;
  };

  // Everything below is drawn again when the preset changes, so the controls stay in step.
  const controls = h("div", { className: "panel" });
  const changed = (patch, reopen = false) => {
    const next = { ...mic.settings, ...patch };
    mic.change(next);
    monitor?.chain.update(mic.settings);
    if (reopen) host.micProcessingChanged?.();
    preset.value = mic.settings.preset;
    note.textContent = PRESETS[mic.settings.preset]?.note ?? "Your own mix of the settings below.";
  };

  const preset = h("select", { ariaLabel: "Microphone preset", className: "preset-select" },
    ...Object.entries(PRESETS).map(([value, p]) => h("option", { value }, p.label)),
    h("option", { value: "custom" }, "Custom"));
  const note = h("p", { className: "muted small" });
  preset.value = mic.settings.preset;
  note.textContent = PRESETS[mic.settings.preset]?.note ?? "Your own mix of the settings below.";
  preset.onchange = () => {
    if (preset.value === "custom") return;
    changed(fromPreset(preset.value), true);
    draw();
  };

  const draw = () => {
    const s = mic.settings;
    const gate = (patch) => changed({ gate: { ...mic.settings.gate, ...patch } });
    const flag = (key, title, help) => {
      const input = h("input", { type: "checkbox", checked: s[key], className: "switch" });
      input.onchange = () => changed({ [key]: input.checked }, true);
      return row(title, help, input);
    };
    const gateDetail = s.gate.mode === "auto"
      ? row("Sensitivity", "Higher hears quieter voices. Stay quiet for a second after turning this on.",
        slider("Gate sensitivity", 0, 100, 5, s.gate.sensitivity, (v) => String(v), (v) => gate({ sensitivity: v })))
      : s.gate.mode === "manual"
        ? row("Threshold", "Sound quieter than this is not sent. The line on the meter shows it.",
          slider("Gate threshold", -60, -10, 1, s.gate.thresholdDb, (v) => `${v} dB`, (v) => gate({ thresholdDb: v })))
        : null;
    controls.replaceChildren(...[
      row("Boost", "For a microphone that is too quiet.", slider("Microphone boost", 0, 12, 1, s.boostDb, (v) => `+${v} dB`, (v) => changed({ boostDb: v }))),
      row("Voice gate", "Keeps noise out while you are not talking.", choices("gate", [["off", "Off"], ["auto", "Automatic"], ["manual", "Manual"]], s.gate.mode, (v) => { gate({ mode: v }); draw(); })),
      gateDetail,
      flag("echoCancellation", "Echo cancellation", "Stops your speakers from coming back through your microphone."),
      flag("noiseSuppression", "Noise suppression", "Reduces fans, air conditioning and keyboards."),
      flag("autoGainControl", "Automatic gain", "Keeps your voice at a steady level."),
    ].filter(Boolean));
  };
  draw();

  box.append(
    h("h3", {}, "Microphone"),
    row("Preset", null, preset),
    note,
    h("div", { className: "setting-block" }, meter.el, h("div", { className: "row between" }, meter.state, clipping)),
    h("div", { className: "row" }, test, h("span", { className: "muted small" }, "Records 4 seconds and plays it back, as others would hear it")),
    controls,
    h("p", { className: "muted small" }, "Remembered for each microphone."));
  queueMicrotask(start); // once the box is on the page
  return box;
}

// ---------------------------------------------------------------- audio: push to talk
function pushToTalkSection() {
  const box = h("div", { className: "panel" });
  const save = (patch) => { host.setPushToTalk({ ...host.pushToTalk(), ...patch }); };
  const draw = () => {
    const cfg = host.pushToTalk();
    const key = h("button", { type: "button", className: "ghost key-button" }, describeKey(cfg));
    const problem = h("p", { className: "error small", role: "alert" });
    key.onclick = async () => {
      key.textContent = "Press a key (Esc cancels)";
      const next = await captureKey();
      const why = next && conflict(next, "ptt");
      if (next && !why) save(next);
      draw();
      if (why) box.querySelector(".error").textContent = why;
    };
    box.replaceChildren(...[
      h("h3", {}, "Push to talk"),
      row("Mode", "Off: the microphone is open until you mute it.",
        choices("ptt", [["off", "Off"], ["hold", "Hold to talk"], ["toggle", "Press to toggle"]], cfg.mode, (v) => { save({ mode: v }); draw(); })),
      cfg.mode !== "off" && row("Key", "On a touch screen, hold the microphone button instead.", key),
      cfg.mode !== "off" && problem,
      cfg.mode === "hold" && row("Release delay", "Keeps sending a moment after you let go, so words are not cut.",
        slider("Release delay", 0, 1000, 50, cfg.delay, (v) => `${v} ms`, (v) => save({ delay: v }))),
      cfg.mode !== "off" && row("Sounds", "A short tone when you start and stop talking.", (() => {
        const input = h("input", { type: "checkbox", checked: cfg.sounds, className: "switch" });
        input.onchange = () => save({ sounds: input.checked });
        return input;
      })()),
      cfg.mode !== "off" && h("p", { className: "muted small" }, "Works while this window is focused. For a key that works inside games, use the desktop app: its shortcuts are in the tray menu."),
    ].filter(Boolean));
  };
  draw();
  return box;
}

// ---------------------------------------------------------------- video and view
function videoPanel() {
  const blur = host.camera()?.getCapabilities?.().backgroundBlur?.includes(true);
  return h("div", { className: "panel" },
    h("h3", {}, "Your camera"),
    row("Picture size", "Larger needs more upload.", select("camHeight", "Picture size", [[360, "360p"], [720, "720p"], [1080, "1080p"]], 720)),
    row("Frames per second", null, select("camFps", "Frames per second", [[15, "15"], [30, "30"], [60, "60"]], 30)),
    row("Blur my background", blur ? "Done by your camera or system." : "Your camera or system doesn't offer this. On Windows 11 look for Studio Effects.",
      blur ? toggle("camBlur", false) : h("span", { className: "muted small" }, "Not available")),
    row("Mirror my picture", "Only for you. Others always see it the right way round.", toggle("mirror", true)),
    h("h3", {}, "Shared screens"),
    row("Watch at once", "Off: you choose when to open a shared screen, which saves data.", toggle("autoWatch", true)),
    row("Least delay", "Best for games. Turn it off if the picture stutters.", toggle("lowLatency", true)),
    row("Chat over a full screen", "New messages of the room show at the edge for a few seconds.", toggle("chatOverlay", true)),
    h("h3", {}, "Save data and power"),
    row("Save data", "Doesn't receive cameras and sends yours small. Voices and shared screens stay.", toggle("saveData", false)),
    row("Performance mode", "Sends a small, slower camera picture and turns off effects. For a computer that is busy with a game.", toggle("lowCpu", false)));
}

function viewPanel() {
  return h("div", { className: "panel" },
    h("h3", {}, "Call"),
    row("Layout", "Also in the header of a call.", select("layout", "Layout", [["grid", "Everyone"], ["game", "Gaming"], ["stream", "Stream focus"], ["small", "Minimal"]], "grid")),
    row("People per row", null, select("gridCols", "People per row", [[0, "Automatic"], [1, "1"], [2, "2"], [3, "3"], [4, "4"], [5, "5"]], 0)),
    row("Your own tile", null, select("selfView", "Your own tile", [["grid", "With the others"], ["corner", "Small, in the corner"], ["hidden", "Hidden"]], "grid")),
    row("Hide other people's cameras", "Shows their picture instead. Their video is not received.", toggle("hideCameras", false)),
    row("Open the chat when I join", "On wide screens.", toggle("openChat", false)),
    h("h3", {}, "Chat"),
    row("Compact messages", "More messages on the screen, without pictures of people.", toggle("compactChat", false)),
    row("Show titles of links", "The server looks them up, so the website doesn't see you.", toggle("linkPreviews", true)),
    row("Show others when I type", null, toggle("sendTyping", true)),
    h("h3", {}, "When BVC opens"),
    row("Start on", null, select("startView", "Start on", [["rooms", "Rooms"], ["friends", "People"]], "rooms")),
    row("Microphone", null, select("startMic", "Microphone when BVC opens", [["last", "Like last time"], ["on", "On"], ["off", "Muted"]], "last")),
    row("Camera", null, select("startCam", "Camera when BVC opens", [["last", "Like last time"], ["on", "On"], ["off", "Off"]], "last")));
}

// ---------------------------------------------------------------- appearance
const MAX_BACKGROUND = 1_500_000; // characters; browsers keep about 5 million for a site

/** Make a picked picture small enough to keep in the browser. */
async function backgroundFrom(file) {
  if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) throw new Error("Use a JPG, PNG or WebP picture");
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" }).catch(() => { throw new Error("That picture can't be read"); });
  for (const side of [1920, 1280, 960]) {
    const k = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
    const canvas = h("canvas", { width: Math.round(bitmap.width * k), height: Math.round(bitmap.height * k) });
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const data = canvas.toDataURL("image/jpeg", 0.8);
    if (data.length < MAX_BACKGROUND) { bitmap.close(); return data; }
  }
  throw new Error("That picture is too detailed. Try a smaller one");
}

function appearancePanel() {
  const saved = localStorage.theme ?? "system";
  const set = (key, value) => { setPref(key, value); applyAppearance(); };
  const file = h("input", { type: "file", accept: "image/jpeg,image/png,image/webp", hidden: true });
  const clear = h("button", { type: "button", className: "ghost", hidden: !pref("background", null), onclick: () => { setPref("background", undefined); applyBackground(); clear.hidden = true; } }, "Remove");
  file.onchange = async () => {
    const picked = file.files[0];
    file.value = "";
    if (!picked) return;
    try {
      if (!setPref("background", await backgroundFrom(picked))) throw new Error("There is no space left in this browser for that picture");
      applyBackground();
      clear.hidden = false;
    } catch (e) { toast(e.message, true); }
  };
  return h("div", { className: "panel" },
    row("Theme", "A call is always dark, so the video stands out.", choices("theme", THEMES, saved, (v) => host.setTheme(v))),
    row("Accent colour", null, choices("accent", ACCENTS, pref("accent", ""), (v) => set("accent", v))),
    row("Background picture", "Only you see it. It stays in this browser.", h("div", { className: "row" }, h("button", { type: "button", className: "ghost", onclick: () => file.click() }, "Choose picture"), clear, file)),
    row("Text size", null, choices("size", SIZES, pref("textSize", ""), (v) => set("textSize", v))),
    row("Reduce motion", "Turns off animations.", toggle("reduceMotion", false, applyAppearance)),
    row("Reduce effects", "Turns off shadows. Easier on slow devices.", toggle("reduceEffects", false, applyAppearance)));
}

// ---------------------------------------------------------------- notifications
function notificationsPanel() {
  const system = h("input", { type: "checkbox", className: "switch", checked: notify.enabled, disabled: !notify.supported });
  system.onchange = async () => {
    if (!system.checked) return setPref("desktopNotifications", false);
    system.checked = await notify.enable();
    if (!system.checked) toast("Your browser blocks notifications for this page. Allow them in its site settings", true);
  };
  const volume = slider("Volume of sounds", 0, 100, 5, pref("soundVolume", 60), (v) => `${v}%`, (v) => setPref("soundVolume", v));
  volume.querySelector("input").onchange = () => { sounds.unlock(); sounds.event("message", true); };
  return h("div", { className: "panel" },
    row("Notifications of the system", notify.supported ? "While BVC is behind another window." : "Not available in this app.", system),
    row("Hide what messages say", "Notifications only tell that something is new.", toggle("hidePreviews", false)),
    h("p", { className: "muted small" }, "Choose which rooms and friends may notify you with the bell in their chat. Do not disturb, in the menu under your name, silences everything."),
    h("h3", {}, "Sounds"),
    row("Sounds of BVC", "Voices are not affected.", toggle("appSounds", true)),
    row("Volume", null, volume),
    ...SOUND_EVENTS.map(([key, title, , standard]) => soundRow(key, title, standard)));
}

function soundRow(key, title, standard) {
  const file = h("input", { type: "file", accept: "audio/*", hidden: true });
  const own = h("option", { value: "own" }, "Your own file");
  const el = h("select", { ariaLabel: `Sound: ${title}` }, ...Object.entries(TUNES).map(([value, t]) => h("option", { value }, t.label)), own, h("option", { value: "none" }, "No sound"));
  el.value = pref(`sound.${key}`, standard);
  const play = () => { sounds.unlock(); sounds.event(key, true); };
  el.onchange = () => {
    if (el.value === "own") { el.value = pref(`sound.${key}`, standard); file.click(); return; }
    setPref(`sound.${key}`, el.value);
    play();
  };
  file.onchange = async () => {
    const picked = file.files[0];
    file.value = "";
    if (!picked) return;
    try {
      await sounds.saveOwn(key, picked);
      setPref(`sound.${key}`, "own");
      el.value = "own";
      play();
    } catch (e) { toast(e.message, true); }
  };
  return row(title, null, h("div", { className: "row" }, el, h("button", { type: "button", className: "ghost", onclick: play, ariaLabel: `Play: ${title}` }, "Play"), file));
}

// ---------------------------------------------------------------- shortcuts
function shortcutsPanel() {
  const box = h("div", { className: "panel" });
  const draw = (problem = "") => {
    box.replaceChildren(
      h("p", { className: "muted small" }, "They work during a call, while you are not typing."),
      ...ACTIONS.map(([action, title]) => {
        const k = hotkey(action);
        const b = h("button", { type: "button", className: "ghost key-button", ariaLabel: `${title}: ${k ? describeKey(k) : "no key"}. Change` }, k ? describeKey(k) : "None");
        b.onclick = async () => {
          b.textContent = "Press a key (Esc cancels)";
          const next = await captureKey();
          const why = next && conflict(next, action);
          if (next && !why) { setHotkey(action, next); host.prefChanged("hotkeys"); }
          draw(why ?? "");
        };
        return row(title, null, h("div", { className: "row" }, b, k && iconButton(`No key for ${title.toLowerCase()}`, ICON.close, () => { setHotkey(action, null); host.prefChanged("hotkeys"); draw(); }, "ghost icon-only plain")));
      }),
      h("p", { className: "error", role: "alert" }, problem),
      h("div", { className: "row" }, h("button", { type: "button", className: "ghost", onclick: () => { resetHotkeys(); host.prefChanged("hotkeys"); draw(); } }, "Back to the standard keys")),
      h("p", { className: "muted small" }, "Push to talk has its own key, under Audio."));
  };
  draw();
  return box;
}

// ---------------------------------------------------------------- dialog
const SECTIONS = [["profile", "Profile", profilePanel], ["account", "Account", accountPanel], ["audio", "Audio", audioPanel], ["video", "Video", videoPanel],
  ["view", "Layout and chat", viewPanel], ["appearance", "Appearance", appearancePanel], ["notifications", "Notifications", notificationsPanel], ["shortcuts", "Shortcuts", shortcutsPanel]];

function build(open) {
  const body = h("div", { className: "settings-body" });
  const tabs = h("div", { className: "tabs", role: "tablist" });
  const show = (id) => {
    meterStop?.();
    meterStop = null;
    stopCapture?.();
    const [, , make] = SECTIONS.find(([key]) => key === id);
    body.replaceChildren(make());
    body.scrollTop = 0;
    for (const t of tabs.children) {
      t.setAttribute("aria-selected", String(t.dataset.id === id));
      t.tabIndex = t.dataset.id === id ? 0 : -1;
    }
  };
  for (const [id, label] of SECTIONS) {
    const t = h("button", { type: "button", role: "tab", className: "tab", textContent: label, onclick: () => show(id) });
    t.dataset.id = id;
    t.onkeydown = (e) => { // arrow keys move between tabs
      const i = SECTIONS.findIndex(([k]) => k === id);
      const next = { ArrowRight: i + 1, ArrowDown: i + 1, ArrowLeft: i - 1, ArrowUp: i - 1 }[e.key];
      if (next === undefined) return;
      e.preventDefault();
      const target = SECTIONS[(next + SECTIONS.length) % SECTIONS.length][0];
      show(target);
      tabs.querySelector(`[data-id="${target}"]`).focus();
    };
    tabs.append(t);
  }
  const close = iconButton("Close settings", ICON.close, () => $("settings").close(), "ghost icon-only plain");
  show(open);
  return h("div", { className: "settings" },
    h("div", { className: "settings-head" }, h("h2", { id: "settings-title" }, "Settings"), close),
    h("div", { className: "settings-main" }, tabs, body));
}
