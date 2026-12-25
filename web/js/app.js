import { activities } from "./activities.js";
import { openAdmin } from "./admin.js";
import { $, API_BASE, api, avatar, h, iconButton, personOf, setAvatar, toast } from "./api.js";
import { mixer, volumePopover } from "./audio.js";
import { ChatView } from "./chat.js";
import { plain } from "./format.js";
import { actionOf, hint } from "./hotkeys.js";
import { ICON } from "./icons.js";
import { live } from "./live.js";
import { PushToTalk, constraintsOf, describeKey, loadPtt, mic, savePtt } from "./mic.js";
import { mini } from "./mini.js";
import { notify, sounds } from "./notify.js";
import { panel } from "./panel.js";
import { pref, setPref } from "./prefs.js";
import { paintSignal, quality } from "./quality.js";
import { applyBackground, initSettings, openSettings } from "./settings.js";
import { SfuClient, setDegradation, setEncoding } from "./sfu.js";
import { STATUS, addFriendDialog, friendStrip, friendsList, openMenu, openNotifications, presenceAvatar, social } from "./social.js";
import { SCREEN_MODES, customMode, streamDialog } from "./stream.js";

// ---------------------------------------------------------------- theme
function setTheme(theme) {
  const root = document.documentElement;
  root.dataset.theme = theme;
  // The browser's own bars on phones.
  document.querySelector('meta[name="theme-color"]').content = getComputedStyle(root).getPropertyValue("--bg");
  if (theme !== "light") setPref("darkTheme", theme);
  for (const b of document.querySelectorAll(".theme-toggle")) {
    b.innerHTML = theme === "light" ? ICON.moon : ICON.sun; // what a click switches to
  }
}

/** Follow the system until someone picks a theme. boot.js has set the first one already. */
function initTheme() {
  const light = matchMedia("(prefers-color-scheme: light)");
  const current = () => document.documentElement.dataset.theme;
  setTheme(current());
  light.onchange = () => { if (!localStorage.theme) setTheme(light.matches ? "light" : "dark"); };
  const lastDark = () => pref("darkTheme", "dark");
  for (const b of document.querySelectorAll(".theme-toggle")) {
    b.onclick = () => {
      localStorage.theme = current() === "light" ? lastDark() : "light";
      setTheme(localStorage.theme);
    };
  }
}

/** "system" follows the device again; anything else is kept. */
function chooseTheme(theme) {
  if (theme === "system") {
    delete localStorage.theme;
    setTheme(matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
  } else {
    localStorage.theme = theme;
    setTheme(theme);
  }
}

// ---------------------------------------------------------------- microphone processing and push to talk
// The settings (mic.js) belong to the microphone in use. What goes to the call is mic.outgoing(),
// the microphone after boost and voice gate; the preview, meters and warnings use the microphone itself.
mic.context = () => sounds.ctx;
mic.onroute = () => syncMicOutput();

const ptt = new PushToTalk(loadPtt(), onTalk);

/** The microphone is switched on, and push to talk (when used) lets it through. */
const micLive = () => prefs.micOn && ptt.transmitting;

/** Send the right track: processed, or the microphone itself when processing isn't available. */
async function syncMicOutput() {
  const track = mic.outgoing(local.audio);
  if (audioTx && audioTx.sender.track !== track) {
    await audioTx.sender.replaceTrack(track).catch((e) => console.warn("microphone track", e));
  }
}

/** Push to talk opened or closed. Others are told nothing: they simply hear silence. */
function onTalk(open) {
  if (local.audio) local.audio.enabled = micLive();
  renderMediaButtons();
  if (ptt.cfg.sounds && selfTile && prefs.micOn) sounds.play([[open ? 880 : 440, 0.06]], { volume: 0.06 });
}

/** Text fields keep their keys; everything else may be push to talk. */
const isTyping = (el) => el.matches?.("input:not([type=range]):not([type=checkbox]), textarea, select, [contenteditable=true]");

function initPushToTalk() {
  document.addEventListener("keydown", (e) => {
    if (!selfTile || isTyping(e.target) || document.querySelector("dialog[open]")) return;
    if (ptt.keydown(e)) e.preventDefault();
  }, true);
  document.addEventListener("keyup", (e) => { if (ptt.keyup(e)) e.preventDefault(); }, true);
  window.addEventListener("blur", () => ptt.releaseAll()); // the key-up would go elsewhere
  document.addEventListener("visibilitychange", () => document.hidden && ptt.releaseAll());
}

/** Play a recorded microphone test on the chosen speaker. */
function playBack(blob) {
  const url = URL.createObjectURL(blob);
  const audio = createAudio();
  audio.src = url;
  return new Promise((resolve) => {
    const done = () => { URL.revokeObjectURL(url); resolve(); };
    audio.onended = audio.onerror = done;
    audio.play().catch(done);
  });
}

// ---------------------------------------------------------------- devices
/** Echo cancellation, noise suppression and automatic gain of the microphone in use. */
const audioProcessing = () => constraintsOf(mic.settings);
/** Camera sizes by height: [width, bitrate in kbps]. */
const CAMERA = { 360: [640, 500], 720: [1280, 1800], 1080: [1920, 3500] };

/** The size and frame rate for the camera, after the settings that save data or work. */
function cameraMode() {
  const saving = pref("saveData", false) || pref("lowCpu", false);
  const height = saving ? 360 : pref("camHeight", 720);
  const [width, kbps] = CAMERA[height] ?? CAMERA[720];
  const fps = saving ? 15 : pref("camFps", 30);
  return { width, height, fps, maxBitrate: kbps * (fps > 30 ? 1500 : 1000) };
}
const cameraConstraints = () => {
  const { width, height, fps } = cameraMode();
  return { width: { ideal: width }, height: { ideal: height }, frameRate: { ideal: fps, max: fps } };
};
const cameraEncoding = () => { const { maxBitrate, fps } = cameraMode(); return { maxBitrate, maxFramerate: fps }; };

/** Use the camera settings on the open camera and on what is sent. */
async function applyCamera() {
  if (local.video) {
    await local.video.applyConstraints(cameraConstraints()).catch((e) => console.warn("camera settings", e));
    await applyBlur(local.video);
  }
  if (videoTx) await setEncoding(videoTx.sender, cameraEncoding());
}

/** Blur that the camera or the system makes itself. The settings only offer it where it exists. */
async function applyBlur(track) {
  if (!track.getCapabilities?.().backgroundBlur?.includes(true)) return;
  await track.applyConstraints({ ...cameraConstraints(), backgroundBlur: pref("camBlur", false) }).catch((e) => console.warn("blur", e));
}

// Chosen devices are remembered in localStorage (micId / camId).
const DEVICES = {
  audio: { saved: "micId", list: "audioinput", menu: "mic-menu", name: "Microphone" },
  video: { saved: "camId", list: "videoinput", menu: "cam-menu", name: "Camera" },
};

/** Open the mic or camera. Without `exactId`, the saved device if present, else the default. */
async function acquire(kind, exactId) {
  const saved = localStorage[DEVICES[kind].saved];
  const deviceId = exactId ? { exact: exactId } : saved ? { ideal: saved } : undefined;
  if (kind === "audio") mic.useDevice(exactId ?? saved ?? null); // each microphone has its own settings
  try {
    const s = await navigator.mediaDevices.getUserMedia({
      [kind]: { ...(kind === "audio" ? audioProcessing() : cameraConstraints()), ...(deviceId && { deviceId }) },
    });
    const track = s.getTracks()[0];
    if (kind === "audio") {
      const real = track.getSettings().deviceId;
      if (real && real !== mic.deviceId) { // the browser picked another microphone than asked
        mic.useDevice(real);
        await track.applyConstraints(audioProcessing()).catch(() => {});
      }
    }
    if (kind === "video") await applyBlur(track);
    track.addEventListener("ended", () => deviceLost(kind, track)); // unplugged, or taken by the system
    return track;
  } catch (e) {
    console.warn(`getUserMedia(${kind}) failed`, e);
    return null;
  }
}

// ---------------------------------------------------------------- local media
const startWith = (key, last) => ({ on: true, off: false })[pref(key, "last")] ?? last !== "false";
const prefs = { micOn: startWith("startMic", localStorage.micOn), camOn: startWith("startCam", localStorage.camOn) };
const local = { audio: null, video: null };
let audioTx = null; // RTCRtpTransceiver for mic, set once in the call
let videoTx = null; // RTCRtpTransceiver for camera
let selfTile = null;

function renderToggle(btn, on, onIcon, offIcon) {
  btn.innerHTML = on ? onIcon : offIcon;
  btn.classList.toggle("off", !on);
  btn.setAttribute("aria-pressed", String(!on)); // pressed means muted or off
}

function renderMediaButtons() {
  for (const id of ["preview-mic", "btn-mic"]) renderToggle($(id), prefs.micOn, ICON.mic, ICON.micOff);
  for (const id of ["preview-cam", "btn-cam"]) renderToggle($(id), prefs.camOn, ICON.cam, ICON.camOff);
  const talkButton = $("btn-mic");
  talkButton.toggleAttribute("data-ptt", ptt.active);
  talkButton.classList.toggle("live", ptt.active && micLive());
  if (ptt.active) {
    talkButton.title = `Push to talk: ${ptt.cfg.mode === "hold" ? "hold" : "press"} ${describeKey(ptt.cfg)}`;
  } else {
    talkButton.title = (prefs.micOn ? "Mute" : "Unmute") + hint("mic");
  }
  talkButton.setAttribute("aria-label", talkButton.title);
  // The words under the buttons.
  talkButton.dataset.label = ptt.active ? "Talk" : prefs.micOn ? "Mute" : "Unmute";
  $("btn-cam").title = $("btn-cam").ariaLabel = (prefs.camOn ? "Turn camera off" : "Turn camera on") + hint("cam");
  $("preview-mic").title = $("preview-mic").ariaLabel = prefs.micOn ? "Mute" : "Unmute";
  $("preview-cam").title = $("preview-cam").ariaLabel = prefs.camOn ? "Turn camera off" : "Turn camera on";
  $("deafened").textContent = `Deafened. You hear nobody${prefs.micOn && local.audio ? ", but they still hear you" : ""}.`;
  mini.paint();
  $("preview-off").classList.toggle("hidden", prefs.camOn && !!local.video);
  const pv = $("preview-video");
  pv.srcObject = local.video ? new MediaStream([local.video]) : null;
  if (selfTile) {
    selfTile.setMic(micLive()); // only here: others see the microphone as on while you use push to talk
    selfTile.setCam(prefs.camOn && !!local.video);
    selfTile.video.srcObject = local.video ? new MediaStream([local.video]) : null;
  }
  localStorage.micOn = prefs.micOn;
  localStorage.camOn = prefs.camOn;
}

/** The microphone or camera in use stopped by itself. Go on with another one if there is any. */
async function deviceLost(kind, track) {
  if (local[kind] !== track || leaving || switching) return;
  const name = DEVICES[kind].name;
  const next = await acquire(kind);
  if (local[kind] !== track) return next?.stop();
  local[kind] = next;
  const label = next?.label;
  if (!next) prefs[kind === "audio" ? "micOn" : "camOn"] = false;
  if (kind === "audio" && next) {
    next.enabled = micLive();
    if (selfTile) speaking.watch("self", next, selfTile.el);
  }
  await (kind === "audio" ? audioTx : videoTx)?.sender.replaceTrack(kind === "audio" ? mic.outgoing(next) : next).catch((e) => console.warn(e));
  renderMediaButtons();
  sendState();
  toast(next ? `${name} was disconnected. Now using ${label || "another one"}` : `${name} was disconnected. Plug it in and turn it on again`, !next);
}

async function toggleMic() {
  prefs.micOn = !prefs.micOn;
  if (prefs.micOn && !local.audio) {
    local.audio = await acquire("audio");
    if (!local.audio) {
      prefs.micOn = false;
      toast("The microphone can't be used. Allow it in the browser's site settings, or check that it is plugged in", true);
    } else if (audioTx) {
      await audioTx.sender.replaceTrack(mic.outgoing(local.audio));
      if (selfTile) speaking.watch("self", local.audio, selfTile.el);
    }
    if (local.audio && selfTile) keepAlive(); // again, now that the microphone is allowed
  }
  if (local.audio) local.audio.enabled = micLive();
  renderMediaButtons();
  sendState();
}

async function toggleCam() {
  if (prefs.camOn) {
    prefs.camOn = false;
    local.video?.stop();
    local.video = null;
    if (videoTx) await videoTx.sender.replaceTrack(null);
  } else {
    const t = await acquire("video");
    if (!t) {
      toast("The camera can't be used. Allow it in the browser's site settings, or close the app that is using it", true);
      return;
    }
    local.video = t;
    prefs.camOn = true;
    if (videoTx) await videoTx.sender.replaceTrack(t);
  }
  renderMediaButtons();
  sendState();
}

// ---------------------------------------------------------------- device menus
let switching = false;

async function listDevices(list) {
  const all = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  // Ids are blank until the browser has permission. "communications" is a Windows duplicate.
  return all.filter((d) => d.kind === list && d.deviceId && d.deviceId !== "communications");
}

const deviceItem = (text, checked, onclick) =>
  h("button", { type: "button", className: "device", role: "menuitemradio", ariaChecked: checked, disabled: switching, onclick }, text);

async function renderDevices(kind) {
  const { saved, list, menu, name } = DEVICES[kind];
  const devices = await listDevices(list);
  const current = local[kind]?.getSettings().deviceId ?? localStorage[saved];
  const items = devices.map((d, i) =>
    deviceItem(d.label || `${name} ${i + 1}`, d.deviceId === current, () => chooseDevice(kind, d.deviceId)));
  if (!items.length) items.push(h("p", {}, `No ${name.toLowerCase()} found, or permission was denied`));
  if (kind === "audio" && canChooseSpeaker) {
    items.unshift(h("h3", {}, name));
    items.push(h("h3", {}, "Speaker"), ...await speakerItems());
  }
  $(menu).replaceChildren(...items);
}

/** Use another mic or camera. If it's off, the choice applies when it is turned on. */
async function chooseDevice(kind, id, { force = false } = {}) {
  if (switching) return;
  const { saved, menu, name } = DEVICES[kind];
  toggleMenu(menu, false);
  const old = local[kind];
  if (!old) {
    localStorage[saved] = id;
    return;
  }
  if (!force && old.getSettings().deviceId === id) return;

  switching = true;
  try {
    // Close the old device first: phones and some browsers can't open two at once.
    old.stop();
    let track = await acquire(kind, id);
    if (track) {
      localStorage[saved] = id;
    } else {
      toast(`Could not use that ${name.toLowerCase()}`, true);
      track = await acquire(kind); // back to the previous one
    }
    if (kind === "video" && !prefs.camOn) { // turned off while switching
      track?.stop();
      track = null;
    }
    local[kind] = track;
    if (!track) prefs[kind === "audio" ? "micOn" : "camOn"] = false;
    if (kind === "audio") {
      if (track) track.enabled = micLive();
      if (track && selfTile) speaking.watch("self", track, selfTile.el);
    }
    await (kind === "audio" ? audioTx : videoTx)?.sender.replaceTrack(kind === "audio" ? mic.outgoing(track) : track);
  } finally {
    switching = false;
    renderMediaButtons();
    sendState();
  }
}

// ---------------------------------------------------------------- speaker
// The chosen speaker is remembered in localStorage (speakerId). Phones choose it themselves.
const canChooseSpeaker = "setSinkId" in HTMLMediaElement.prototype;
let speakerId = ""; // in use now; "" is the system's default

const useSpeaker = (output) => (output.sinkId === speakerId ? null : output.setSinkId?.(speakerId));

/** An audio element for someone's sound. */
function createAudio() {
  const el = Object.assign(new Audio(), { autoplay: true });
  useSpeaker(el)?.catch((e) => console.warn("speaker", e));
  return el;
}

/** Play everything on the saved speaker, or on the default one while that is unplugged. */
async function updateSpeaker() {
  if (!canChooseSpeaker) return;
  const saved = localStorage.speakerId;
  speakerId = (await listDevices("audiooutput")).some((d) => d.deviceId === saved) ? saved : "";
  const outputs = [...peers.values()].flatMap((p) => [p.audioEl, p.screenAudioEl]);
  await Promise.all([...outputs, sounds.ctx].filter(Boolean).map(useSpeaker));
  mixer.refresh(); // Web Audio can only follow the speaker where the browser supports it
}

async function chooseSpeaker(id) {
  toggleMenu("mic-menu", false);
  localStorage.speakerId = id;
  try {
    await updateSpeaker();
  } catch (e) {
    console.warn("speaker", e);
    toast("Could not use that speaker", true);
    delete localStorage.speakerId;
    updateSpeaker().catch(() => {});
  }
}

async function speakerItems() {
  const devices = await listDevices("audiooutput");
  const byDefault = devices.find((d) => d.deviceId === "default");
  const items = [
    deviceItem(byDefault?.label || "System default", !speakerId, () => chooseSpeaker("")),
    ...devices.filter((d) => d !== byDefault).map((d, i) =>
      deviceItem(d.label || `Speaker ${i + 1}`, d.deviceId === speakerId, () => chooseSpeaker(d.deviceId))),
  ];
  // Firefox may leave some out of the list. Its own dialog has them all.
  if (navigator.mediaDevices.selectAudioOutput) {
    items.push(deviceItem("Other speaker…", false, async () => {
      const picked = await navigator.mediaDevices.selectAudioOutput().catch(() => null); // null: cancelled
      if (picked) chooseSpeaker(picked.deviceId);
    }));
  }
  return items;
}

// ---------------------------------------------------------------- volume of shared screens
// The sound of every person, and of their shared screen, goes through the mixer (audio.js):
// 0 to 200 %, remembered by account. Older versions kept the level of a shared screen by name in
// localStorage (screenVolumes), from 0 to 1; it is still read once, as the starting level.
const screenVolumes = JSON.parse(localStorage.screenVolumes ?? "{}");
// iPhones leave the volume of an audio element to their buttons. Web Audio takes over there.
const canSetVolume = Object.assign(new Audio(), { volume: 0.5 }).volume === 0.5;

mixer.context = () => sounds.ctx;
mixer.elementVolumeWorks = canSetVolume;
mixer.speakerAllowsWebAudio = () => !speakerId || "setSinkId" in AudioContext.prototype;
mixer.legacyLevel = (name, kind) =>
  kind === "share" && screenVolumes[name] != null ? Math.round(screenVolumes[name] * 100) : undefined;

/** Mute button and slider for the sound of someone's shared screen. */
function createVolume(channel) {
  let before = 100; // what unmuting goes back to
  const name = channel.person.name;
  const button = h("button", { type: "button" });
  const slider = h("input", { type: "range", min: 0, max: 200, step: 5, ariaLabel: `Volume of ${name}'s screen` });
  const paint = () => {
    const level = channel.muted ? 0 : channel.level;
    slider.value = level;
    slider.style.setProperty("--value", `${level / 2}%`);
    button.innerHTML = level ? ICON.volume : ICON.volumeOff;
    button.title = button.ariaLabel = level ? "Mute this screen for me" : "Unmute this screen for me";
  };
  channel.onchange = paint;
  button.onclick = () => {
    if (channel.muted || channel.level === 0) {
      channel.setMuted(false);
      if (channel.level === 0) channel.setLevel(before);
    } else {
      before = channel.level;
      channel.setMuted(true);
    }
  };
  slider.oninput = () => channel.setLevel(+slider.value);
  slider.onchange = () => mixer.remember(channel.key, channel.level);
  paint();
  return h("div", { className: "volume" }, button, slider);
}

// ---------------------------------------------------------------- speaking indicator
const speaking = {
  ctx: null,
  others: 0, // when someone else was last heard
  items: new Map(), // key -> { analyser, el, buf }
  start() {
    this.ctx = new AudioContext();
    setInterval(() => {
      for (const it of this.items.values()) {
        it.analyser.getByteTimeDomainData(it.buf);
        let sum = 0;
        for (const v of it.buf) sum += (v - 128) ** 2;
        const rms = Math.sqrt(sum / it.buf.length);
        const on = rms > 6 && it.enabled();
        if (on !== it.on) { it.on = on; it.el.classList.toggle("speaking", on); mini.speaking(it.key, on); }
        if (on && it.key !== "self") this.others = Date.now();
      }
      // Turn shared screens down while someone talks, and a moment longer.
      mixer.setDucked(pref("duck", false) && Date.now() - this.others < 900);
    }, 150);
  },
  watch(key, track, el, enabled = () => track.enabled) {
    if (!this.ctx) return;
    this.unwatch(key);
    const src = this.ctx.createMediaStreamSource(new MediaStream([track]));
    const analyser = this.ctx.createAnalyser();
    analyser.fftSize = 512;
    src.connect(analyser);
    this.items.set(key, { key, on: false, analyser, src, el, enabled, buf: new Uint8Array(analyser.fftSize) });
  },
  unwatch(key) {
    const it = this.items.get(key);
    if (!it) return;
    it.src.disconnect();
    it.el.classList.remove("speaking");
    this.items.delete(key);
  },
};

sounds.silent = () => mixer.deafened;

// ---------------------------------------------------------------- tiles & layout
const tiles = new Set();
let pinned = null; // the tile someone chose to see large

/** `person` is { name, userId, avatar }; a peer info from the server or a plain name works too. */
function createTile(person, { self = false, screen = false } = {}) {
  const video = h("video", { autoplay: true, playsInline: true, muted: true });
  const letter = h("span");
  const label = h("span", { className: "label" });
  const micEl = h("span", { className: "mic" });
  const deafEl = h("span", { className: "mic" });
  const signal = h("span", { className: "signal-box hidden", role: "img" });
  const info = screen && h("span", { className: "stream-info" });
  const tools = h("div", { className: "tile-tools" });
  const el = h("div", { className: "tile" + (self ? " self" : "") + (screen ? " screen" : "") },
    video, h("div", { className: "avatar" }, letter),
    h("div", { className: "name" }, micEl, deafEl, label, signal, info), tools);
  const pinButton = iconButton("Show large", ICON.pin, () => pinTile(tile), "tile-tool");
  const caption = (name) => (screen ? `${name}'s screen` : self ? `${name} (you)` : name);
  const setPerson = (next) => {
    const p = personOf(next);
    label.textContent = caption(p.name);
    setAvatar(letter, p);
  };
  setPerson(person);
  if (screen && !self) addScreenTools(tools, el, video);
  tools.append(pinButton);
  let volBtn = null;
  let size = "";
  let viewers = 0;
  const paintInfo = () => {
    if (info) info.textContent = [size, viewers && `${viewers} watching`].filter(Boolean).join(", ");
  };
  const tile = {
    el, video, self, screen, tools, setPerson, pinButton,
    setMic(on) { micEl.innerHTML = on || screen ? "" : ICON.micOff; micEl.title = on ? "" : "Muted"; },
    setDeafened(on) { deafEl.innerHTML = on ? ICON.headphonesOff : ""; deafEl.title = on ? "Deafened" : ""; },
    setCam(on) { el.classList.toggle("cam-off", !on); },
    /** Only a weak connection is shown: that is when it explains what you hear. */
    setQuality(level, name) {
      signal.classList.toggle("hidden", !level || level > 2);
      paintSignal(signal, level, name);
    },
    setSize(text) { if (text !== size) { size = text; paintInfo(); } },
    setViewers(n) { if (n !== viewers) { viewers = n; paintInfo(); } },
    /** The speaker button of this person's tile, shown once there is sound to adjust. */
    bindVolume(channel) {
      volBtn = h("button", { className: "tile-tool tile-vol", type: "button", hidden: true });
      volBtn.setAttribute("aria-haspopup", "dialog");
      volBtn.setAttribute("aria-expanded", "false");
      tools.append(volBtn);
      const paint = () => {
        const off = channel.muted || channel.level === 0;
        const text = `Volume of ${channel.person.name}: ${channel.muted ? "muted for me" : `${channel.level}%`}`;
        volBtn.hidden = !channel.hasAudio;
        volBtn.innerHTML = off ? ICON.volumeOff : ICON.volume;
        volBtn.classList.toggle("modified", off || channel.level !== 100);
        volBtn.title = text;
        volBtn.setAttribute("aria-label", text);
      };
      channel.onchange = paint;
      volBtn.onclick = () => volumePopover.toggle(volBtn, channel);
      paint();
    },
    openVolume(channel) { volumePopover.show(volBtn, channel); },
    remove() {
      tiles.delete(tile);
      if (pinned === tile) pinned = null;
      if (document.fullscreenElement === el) document.exitFullscreen().catch(() => {});
      el.remove();
      updateLayout();
    },
  };
  tiles.add(tile);
  updateLayout();
  return tile;
}

function pinTile(tile) {
  pinned = pinned === tile ? null : tile;
  updateLayout();
}

const LAYOUTS = [["grid", "Everyone", "Cameras in a grid, shared screens above."], ["game", "Gaming", "Small tiles and no blur, for a window beside a game."],
  ["stream", "Stream focus", "Only the shared screen while there is one."], ["small", "Minimal", "Names and pictures only. Cameras are not received."]];
const layoutNow = () => pref("layout", "grid");

function chooseLayout(id) {
  setPref("layout", id);
  applyLayout();
}
function nextLayout() {
  const [id, label] = LAYOUTS[(LAYOUTS.findIndex(([key]) => key === layoutNow()) + 1) % LAYOUTS.length];
  chooseLayout(id);
  toast(`Layout: ${label}`);
}

/** Everything that depends on the layout and view settings. */
function applyLayout() {
  $("stage").dataset.layout = layoutNow();
  $("stage").dataset.self = pref("selfView", "grid");
  $("stage").classList.toggle("mirror-off", !pref("mirror", true));
  peers.forEach((p) => { applyInfo(p); queueSync(p); });
  updateLayout();
}

/** Put every tile in its place: the pinned one or the shared screens large, the others in the grid. */
function updateLayout() {
  const large = (t) => (pinned ? t === pinned : t.screen);
  for (const t of tiles) {
    const box = large(t) ? $("spotlight") : $("grid");
    if (t.el.parentElement !== box) {
      box.append(t.el);
      if (t.video.srcObject) t.video.play().catch(() => {}); // moving a video stops it
    }
    const on = t === pinned;
    t.el.classList.toggle("pinned", on);
    t.pinButton.title = t.pinButton.ariaLabel = on ? "Back to the normal size" : "Show large";
    t.pinButton.setAttribute("aria-pressed", String(on));
  }
  const n = [...$("grid").children].filter((c) => !(c.classList.contains("self") && pref("selfView", "grid") !== "grid")).length;
  const chosen = pref("gridCols", 0);
  // Three people sit side by side where there is room for it.
  const cols = chosen || (n <= 1 ? 1 : n === 3 && $("stage").clientWidth > 760 ? 3 : n <= 4 ? 2 : n <= 9 ? 3 : 4);
  $("grid").style.setProperty("--cols", Math.max(1, Math.min(cols, n || 1)));
  $("grid").style.setProperty("--cols-sm", n <= 1 ? 1 : 2); // phones: 2 columns at most, the grid scrolls
  $("stage").classList.toggle("has-spotlight", $("spotlight").children.length > 0);
  $("people-count").textContent = `${peers.size + 1} in call`;
  // Voices come from where the tiles are, when that is switched on.
  const order = pref("spatial", false) ? [...peers.values()].map((p) => [p, p.tile.el.getBoundingClientRect().left])
    .sort((a, b) => a[1] - b[1]).map(([p]) => p.voice?.key) : [];
  mixer.spread(order);
}

// ---------------------------------------------------------------- call state
let ws = null;
let sfu = null;
let selfId = null;
let roomId = null;
let myName = null;
let sfuReady = null; // resolves to the SfuClient once it is publishing
let screenShare = null; // { stream, mode, mids, trackNames, tile }
let screenCounter = 0;
let adminScreens = false; // only admins may share a screen in this room
let leaving = false;
let reconnecting = false;
let mediaFailures = 0; // in a row, without a working media connection in between
let cfg = null; // from /api/config
let cfgAt = 0;
let lastHeard = 0; // when the server last sent something
let lastCheck = 0;

/** Identifies this tab, so the server can tell "reconnecting" from "joined elsewhere". */
const clientId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** peerId -> { info, tile, audioEl, screenTile, screenAudioEl, screenVolume, pulled: Map<trackName,{mid,kind}>, chain, retries } */
const peers = new Map();
/** mid -> { peerId, kind } for tracks we receive */
const midMap = new Map();

function send(msg) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}
function sendState() {
  // Phones stop the camera while the screen is locked or another app is open.
  const camPaused = document.hidden && matchMedia("(pointer: coarse)").matches;
  send({ type: "state", micOn: prefs.micOn && !!local.audio, camOn: prefs.camOn && !!local.video && !camPaused, deafened: mixer.deafened });
}

/** Android app only: keep the call going while the phone is locked. Does nothing in a browser. */
function keepAlive() {
  window.Capacitor?.Plugins?.Call?.start().catch((e) => console.warn("keep alive", e));
}

async function joinCall(room) {
  myName = me.displayName;
  roomId = room.id;
  await connect(false);
  history.replaceState(null, "", `/room/${roomId}`);
  lastCheck = Date.now();
  setInterval(checkConnection, 5000);
  window.addEventListener("online", checkSoon);
  document.addEventListener("visibilitychange", () => {
    sendState();
    if (!document.hidden) checkSoon(); // a phone may have been asleep
  });
}

/** Open the room's socket and enter once the server welcomes us. Also used to get back in. */
async function connect(rejoin) {
  // Reuse it when reconnecting: right after a network problem, a request may go out on a
  // connection that died and hang, while a WebSocket always opens a new one. The TURN
  // credentials in it last 24 hours.
  if (!cfg || Date.now() - cfgAt > 12 * 3600_000) {
    cfg = await api("GET", "/config");
    cfgAt = Date.now();
  }
  const url = new URL(`${API_BASE || location.origin}/api/rooms/${roomId}/ws?client=${clientId}&rejoin=${rejoin}`);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const sock = new WebSocket(url);
  await new Promise((resolve, reject) => {
    const fail = (message, kind) => {
      clearTimeout(timer);
      sock.onmessage = sock.onclose = null;
      sock.close();
      reject(Object.assign(new Error(message), { kind }));
    };
    const timer = setTimeout(() => fail("Could not connect to the server", "timeout"), rejoin ? 6000 : 10000);
    sock.onclose = () => fail("Could not connect to the server", "closed");
    sock.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === "bye") return fail(msg.message, "bye");
      if (msg.type !== "welcome") return;
      clearTimeout(timer);
      ws = sock;
      lastHeard = Date.now();
      sock.onclose = reconnect;
      sock.onmessage = (ev) => {
        lastHeard = Date.now();
        handleServerMsg(JSON.parse(ev.data));
      };
      enterRoom(msg);
      resolve();
    };
  });
}

/** Keep trying to get back into the room after the connection was lost. */
async function reconnect() {
  if (leaving || reconnecting) return;
  reconnecting = true;
  quality.reconnects++;
  quality.reset();
  $("reconnecting").classList.remove("hidden");
  sounds.disconnect();
  ws.onclose = ws.onmessage = null;
  ws.close(4000); // tells the server we are coming back, if it still hears us
  for (let wait = 1000; !leaving; wait = Math.min(wait * 2, 10000)) {
    try {
      await connect(true);
      break;
    } catch (e) {
      if (e.kind === "bye") return exit(e.message);
      console.warn("reconnect failed, trying again", e);
      if (e.kind === "timeout") continue; // that was long enough
    }
    // A refused WebSocket doesn't say why, so ask whether we are still logged in.
    const loggedOut = await api("GET", "/auth/me", undefined, 3000).then(() => false, (e) => e.status === 401);
    if (loggedOut) return exit("Your login has expired. Please log in again.");
    // Try at once when the network comes back.
    await Promise.race([sleep(wait), new Promise((r) => window.addEventListener("online", r, { once: true }))]);
  }
  reconnecting = false;
  $("reconnecting").classList.add("hidden");
  sounds.event("join");
  toast("Connected again");
}

/** Every 5 s: a dead connection often reports nothing, so notice when the server is silent. */
function checkConnection() {
  const now = Date.now();
  // Browsers slow down timers of hidden tabs. Silence means nothing if we didn't ping.
  const onTime = now - lastCheck < 10000;
  lastCheck = now;
  if (reconnecting) return;
  if (onTime && now - lastHeard > 12000) reconnect();
  else send({ type: "ping" });
}

/** After the network changed or a phone was unlocked: check soon whether the connection survived. */
function checkSoon() {
  if (reconnecting) return;
  const asked = Date.now();
  send({ type: "ping" });
  setTimeout(() => { if (lastHeard < asked) reconnect(); }, 4000);
}

/** Show how long you have been in the call. Keeps counting through a reconnect. */
function startTimer() {
  const started = Date.now();
  const tick = () => {
    const s = Math.floor((Date.now() - started) / 1000);
    const parts = [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((n) => String(n).padStart(2, "0"));
    $("call-timer").textContent = (parts[0] === "00" ? parts.slice(1) : parts).join(":");
  };
  tick();
  setInterval(tick, 1000);
}

function showCall(name) {
  closeConversation();
  $("lobby").classList.add("hidden");
  document.body.classList.add("in-call");
  document.title = `${name}, BVC`;
  social.changed(); // puts the number of unread messages back in the title
  $("call").classList.remove("hidden");
  $("room-name").textContent = name;
  // The admin panel takes the place of the people, so the call controls stay within reach.
  $("stage").before($("admin"));
  $("close-admin").textContent = "Back to call";
  $("call-admin").classList.toggle("hidden", !me.isAdmin);
  startTimer();
  keepAlive();
  speaking.start();
  mutedWatch.start();
  mic.prepare(); // the click that joined created the audio context
  if (ptt.active) toast(`Push to talk is on: ${ptt.cfg.mode === "hold" ? "hold" : "press"} ${describeKey(ptt.cfg)} to talk`);
  updateSpeaker().catch((e) => console.warn("speaker", e));
  sounds.event("join");
  quality.start();
  panel.room = { id: roomId, name };
  if (pref("openChat", false) && matchMedia("(min-width: 1000px)").matches) panel.open("chat");
  panel.badge();
  selfTile = createTile(accountPerson(me), { self: true });
  applyLayout();
  renderMediaButtons();
  if (local.audio) speaking.watch("self", local.audio, selfTile.el);
}

/** Start from the server's list of who is here. After a reconnect, everything is rebuilt. */
function enterRoom(welcome) {
  if (!selfTile) showCall(welcome.roomName);
  sfu?.close();
  sfu = audioTx = videoTx = null;
  for (const id of [...peers.keys()]) removePeer(id, { quiet: true });
  if (screenShare) Object.assign(screenShare, { mids: [], trackNames: [] }); // those were in the old session
  selfId = welcome.selfId;
  adminScreens = welcome.adminScreens;
  activities.update(welcome.activities, welcome.now);
  welcome.peers.forEach(addPeer);
  sfuReady = setupSfu();
  sfuReady.catch((e) => console.warn("media setup stopped", e));
  peers.forEach(queueSync);
}

/**
 * After a network problem the browser may still hold HTTP connections that died without
 * notice (up to 6 per server), and requests on them hang. Use each once with a short
 * timeout, so the dead ones are closed before the requests that matter.
 */
async function dropDeadConnections() {
  const probe = () => api("GET", "/auth/me", undefined, 2500).catch(() => {});
  await Promise.all(Array.from({ length: 6 }, probe));
}

/** Connect to the SFU and publish our tracks. Retries until it works or we left this connection. */
async function setupSfu() {
  const id = selfId;
  const checkCurrent = () => {
    if (leaving || selfId !== id) throw new Error("connection was replaced");
  };
  for (let wait = 2000; ; wait = Math.min(wait * 2, 15000)) {
    const client = new SfuClient({
      apiBase: API_BASE, iceServers: cfg.iceServers, room: roomId,
      onTrack: (track, mid, receiver) => { if (client === sfu) onTrack(track, mid, receiver); },
    });
    sfu = client;
    watchMedia(client);
    try {
      if (reconnecting || wait > 2000) await dropDeadConnections();
      quality.sfu = (await client.connect()).sfu;
      if (local.audio) local.audio.enabled = micLive();
      const pushed = await client.pushTracks([
        // When the connection is full, voices go first.
        { track: mic.outgoing(local.audio), kind: "audio", trackName: `${id}-audio`, encoding: { priority: "high", networkPriority: "high" } },
        { track: local.video, kind: "video", trackName: `${id}-video`, encoding: cameraEncoding() },
      ]);
      checkCurrent();
      audioTx = pushed[0].transceiver;
      videoTx = pushed[1].transceiver;
      // The mic or camera may have been switched while we were connecting.
      for (const [tx, track] of [[audioTx, mic.outgoing(local.audio)], [videoTx, local.video]]) {
        if (tx.sender.track !== track) await tx.sender.replaceTrack(track);
      }
      await client.waitForConnected();
      checkCurrent();
      send({
        type: "publish",
        sessionId: client.sessionId,
        tracks: [
          { trackName: `${id}-audio`, kind: "audio" },
          { trackName: `${id}-video`, kind: "video" },
        ],
      });
      sendState();
      if (quality.level) send({ type: "quality", level: quality.level });
      watchingSent = "";
      tellWatching();
      if (screenShare) publishScreen(client); // still sharing from before a reconnect
      return client;
    } catch (e) {
      client.close();
      checkCurrent();
      console.error(e);
      if (wait === 2000) toast(`Could not start media, trying again: ${e.message}`, true);
      await sleep(wait);
      checkCurrent();
    }
  }
}

/** Reconnect when the media connection dies, even if the server connection still works. */
function watchMedia(client) {
  let timer;
  const lost = () => {
    clearTimeout(timer);
    if (client !== sfu || leaving || reconnecting) return;
    // Something blocks media completely: stop, so we don't keep leaving and entering.
    if (++mediaFailures > 3) return toast("No audio/video connection. Your network may be blocking it", true);
    reconnect();
  };
  client.pc.addEventListener("iceconnectionstatechange", () => {
    const state = client.pc.iceConnectionState;
    clearTimeout(timer);
    if (state === "connected" || state === "completed") mediaFailures = 0;
    else if (state === "disconnected") timer = setTimeout(lost, 8000); // often recovers by itself
    else if (state === "failed") lost();
  });
}

function handleServerMsg(msg) {
  switch (msg.type) {
    case "peer-joined":
      addPeer(msg.peer);
      sounds.event("join");
      toast(`${msg.peer.username} joined`);
      break;
    case "peer-replaced": // the same person on a new connection
      removePeer(msg.peerId, { quiet: true });
      addPeer(msg.peer);
      break;
    case "peer-updated": {
      const peer = peers.get(msg.peer.id) ?? addPeer(msg.peer);
      peer.info = msg.peer;
      applyInfo(peer);
      queueSync(peer);
      break;
    }
    case "peer-left":
      removePeer(msg.peerId);
      break;
    case "activities":
      activities.update(msg.activities, msg.now);
      break;
    case "wheel":
      activities.spun(msg);
      break;
    case "room-changed":
      adminScreens = msg.adminScreens;
      if (adminScreens && !me.isAdmin) toast("Only admins can share their screen in this room now");
      break;
    case "screen-asked":
      toast(`${msg.from} asks you to share your screen`, false, canShare && !screenShare && { label: "Share", run: () => setTimeout(() => toggleMenu("screen-menu", true)) });
      break;
    case "error":
      if (msg.code === "no-screen") stopScreen();
      toast(msg.message, true);
      break;
    case "bye": // removed from the room, or joined from another device
      exit(msg.message);
      break;
  }
}

function addPeer(info) {
  const tile = createTile(info);
  const audioEl = createAudio();
  const peer = {
    info, tile, audioEl, voice: mixer.channel(personOf(info), "voice", audioEl),
    screenTile: null, screenAudioEl: null, share: null, screenVolume: null,
    watch: pref("autoWatch", true), // whether their shared screen is received
    sharing: info.tracks.some((t) => t.kind === "screen"), // no message for what was there before
    pulled: new Map(), chain: Promise.resolve(), retries: 0,
  };
  tile.bindVolume(peer.voice);
  peers.set(info.id, peer);
  applyInfo(peer);
  updateLayout();
  return peer;
}

/** Account ids whose camera this person switched off for themselves, until the page closes. */
const hiddenCameras = new Set();
const wantsCamera = (peer) => !pref("hideCameras", false) && !pref("saveData", false) && layoutNow() !== "small"
  && !hiddenCameras.has(peer.info.userId);
/** Whether to receive a track. What isn't wanted is not sent to us at all, which saves data. */
const wants = (peer, kind) => (kind === "video" ? wantsCamera(peer) : kind === "screen" || kind === "screen-audio" ? peer.watch : true);

function applyInfo(peer) {
  const { info } = peer;
  const person = personOf(info);
  peer.tile.setPerson(person); // a new name or picture shows at once
  peer.screenTile?.setPerson(person);
  peer.voice.person = peer.share ? (peer.share.person = person) : person;
  peer.tile.setMic(info.micOn);
  peer.tile.setDeafened(info.deafened);
  peer.tile.setCam(info.camOn && wantsCamera(peer));
  peer.tile.setQuality(info.quality, info.username);
  peer.tile.el.classList.toggle("reconnecting", info.reconnecting);
  const sharing = info.tracks.some((t) => t.kind === "screen");
  if (sharing && !peer.sharing) toast(`${info.username} is sharing their screen`);
  if (!sharing && peer.sharing) {
    toast(`${info.username} stopped sharing their screen`);
    peer.watch = pref("autoWatch", true);
  }
  peer.sharing = sharing;
  offerScreen(peer, sharing && !peer.watch);
  paintViewers();
  panel.refreshPeople();
  mini.paint();
}

/** A tile in place of a shared screen that isn't being watched. */
function offerScreen(peer, show) {
  if (!show) { peer.offer?.remove(); peer.offer = null; return; }
  if (peer.offer) return;
  peer.offer = h("div", { className: "tile offer" }, h("strong", {}, `${peer.info.username} is sharing`),
    h("button", { type: "button", className: "primary compact", onclick: () => watchScreen(peer, true) }, "Watch"));
  $("grid").append(peer.offer);
  updateLayout();
}

function watchScreen(peer, on) {
  peer.watch = on;
  applyInfo(peer);
  queueSync(peer);
  updateLayout();
}

let watchingSent = "";
/** Tell the room whose shared screens are open here, so they can see how many people watch. */
function tellWatching() {
  const ids = [...peers.values()].filter((p) => p.screenTile).map((p) => p.info.id).sort();
  if (String(ids) === watchingSent) return;
  watchingSent = String(ids);
  send({ type: "watching", peers: ids });
}

function paintViewers() {
  const count = (id) => [...peers.values()].filter((p) => p.info.watching?.includes(id)).length;
  screenShare?.tile.setViewers(count(selfId));
  for (const p of peers.values()) p.screenTile?.setViewers(count(p.info.id) + 1);
}

/** What the People tab and the mini window show, and what can be done with each person. */
const peopleNow = () => [
  { self: true, actions: () => [], info: { id: selfId, userId: me.id, username: me.displayName, name: me.displayName, avatar: me.avatar, micOn: prefs.micOn && !!local.audio, deafened: mixer.deafened, quality: quality.level, tracks: screenShare ? [{ kind: "screen" }] : [] } },
  ...[...peers.values()].map((peer) => ({
    self: false, info: peer.info,
    actions: (button) => [
      peer.voice.hasAudio && ["Volume and balance", () => volumePopover.show(button, peer.voice)],
      ["Show large", () => { pinned = null; pinTile(peer.tile); }],
      peer.info.camOn && [hiddenCameras.has(peer.info.userId) ? "Show their camera" : "Hide their camera", () => {
        if (!hiddenCameras.delete(peer.info.userId)) hiddenCameras.add(peer.info.userId);
        applyInfo(peer);
        queueSync(peer);
      }],
      peer.sharing ? [peer.watch ? "Stop watching their screen" : "Watch their screen", () => watchScreen(peer, !peer.watch)]
        : ["Ask them to share their screen", () => { send({ type: "ask-screen", peer: peer.info.id }); toast(`${peer.info.username} was asked`); }],
    ],
  })),
];

function removePeer(id, { quiet = false } = {}) {
  const peer = peers.get(id);
  if (!peer) return;
  peers.delete(id);
  const mids = [...peer.pulled.values()].map((p) => p.mid);
  for (const [, p] of peer.pulled) detach(peer, p.kind);
  peer.pulled.clear();
  mids.forEach((m) => midMap.delete(m));
  sfu?.closeTracks(mids).catch((e) => console.warn("close tracks", e));
  speaking.unwatch(id);
  peer.voice.dispose();
  peer.share?.dispose();
  peer.offer?.remove();
  peer.tile.remove();
  updateLayout();
  paintViewers();
  panel.refreshPeople();
  if (quiet) return;
  sounds.event("leave");
  toast(`${peer.info.username} left`);
}

// Pull/close a peer's tracks so what we receive matches what they publish.
function queueSync(peer) {
  peer.chain = peer.chain.then(() => syncPeer(peer)).catch((e) => {
    console.warn("sync", e);
    retrySync(peer);
  });
}

function retrySync(peer) {
  if (peer.retries >= 5 || peers.get(peer.info.id) !== peer) return;
  peer.retries++;
  setTimeout(() => queueSync(peer), 1000 * peer.retries);
}

async function syncPeer(peer) {
  let client;
  try { client = await sfuReady; } catch { return; }
  if (client !== sfu || peers.get(peer.info.id) !== peer) return;
  const { sessionId, tracks } = peer.info;
  const wanted = sessionId ? tracks.filter((t) => wants(peer, t.kind)) : [];
  const wantedNames = new Set(wanted.map((t) => t.trackName));

  const toClose = [];
  for (const [name, p] of peer.pulled) {
    if (!wantedNames.has(name)) {
      toClose.push(p.mid);
      peer.pulled.delete(name);
      midMap.delete(p.mid);
      detach(peer, p.kind);
    }
  }
  if (toClose.length) await client.closeTracks(toClose);

  const toPull = wanted.filter((t) => !peer.pulled.has(t.trackName));
  if (!toPull.length) return;

  const results = await client.pullTracks(
    toPull.map((t) => ({ sessionId, trackName: t.trackName })),
    (mid, r) => {
      if (client !== sfu) return;
      const t = toPull.find((x) => x.trackName === r.trackName);
      midMap.set(mid, { peerId: peer.info.id, kind: t.kind });
      peer.pulled.set(t.trackName, { mid, kind: t.kind });
    }
  );

  // Peer left while we were pulling: drop what we just added.
  if (peers.get(peer.info.id) !== peer) {
    const mids = [...peer.pulled.values()].map((p) => p.mid);
    peer.pulled.clear();
    if (client === sfu) await client.closeTracks(mids);
    return;
  }

  const failed = results.filter((r) => r.error);
  if (failed.length) {
    console.warn("pull failed, retrying", failed);
    retrySync(peer);
  } else {
    peer.retries = 0;
  }
}

function onTrack(track, mid, receiver) {
  const m = midMap.get(mid);
  const peer = m && peers.get(m.peerId);
  if (!peer) return;
  switch (m.kind) {
    case "audio":
      peer.voice.setStream(new MediaStream([track]));
      speaking.watch(peer.info.id, track, peer.tile.el, () => peer.info.micOn);
      break;
    case "video":
      peer.tile.video.srcObject = new MediaStream([track]);
      break;
    case "screen":
      if (!peer.screenTile) {
        peer.screenTile = createTile(peer.info, { screen: true });
        peer.screenTile.tools.prepend(iconButton("Stop watching", ICON.eyeOff, () => watchScreen(peer, false), "tile-tool"));
      }
      peer.screenTile.video.srcObject = new MediaStream([track]);
      if ("jitterBufferTarget" in receiver) receiver.jitterBufferTarget = pref("lowLatency", true) ? 0 : null;
      tellWatching();
      paintViewers();
      break;
    case "screen-audio":
      if (!peer.screenAudioEl) {
        peer.screenAudioEl = createAudio();
        peer.share = mixer.channel(personOf(peer.info), "share", peer.screenAudioEl);
        peer.screenVolume = createVolume(peer.share);
      }
      peer.share.setStream(new MediaStream([track]));
      break;
  }
  // The picture and its sound arrive in any order.
  if (peer.screenTile && peer.screenVolume) peer.screenTile.el.append(peer.screenVolume);
  updateLayout();
}

function detach(peer, kind) {
  if (kind === "screen") {
    peer.screenTile?.remove();
    peer.screenTile = null;
    tellWatching();
  } else if (kind === "screen-audio" && peer.screenAudioEl) {
    peer.share.dispose();
    peer.screenVolume.remove();
    peer.share = peer.screenAudioEl = peer.screenVolume = null;
  } else if (kind === "audio") {
    speaking.unwatch(peer.info.id);
    peer.voice.clear();
  } else if (kind === "video") {
    peer.tile.video.srcObject = null;
  }
}

// ---------------------------------------------------------------- screen share
/**
 * Chrome shrinks a "balanced" picture in the first seconds, before it knows how fast the
 * connection is, and then often leaves it small. When there is bandwidth for the full
 * bitrate, switching the preference away and back makes it try full size again. Each try
 * waits twice as long as the last (up to a minute), so a picture that really doesn't fit won't keep jumping.
 */
function keepFullSize({ mid, transceiver: { sender } }, track, share) {
  let wait = 8000;
  let next = Date.now() + wait;
  const client = sfu;
  const timer = setInterval(async () => {
    if (track.readyState === "ended" || client !== sfu) return clearInterval(timer);
    const { mode } = share; // it can change while sharing
    if (Date.now() < next || mode.keep !== "balanced") return;
    let out, pair;
    for (const s of (await client.pc.getStats()).values()) {
      if (s.type === "outbound-rtp" && s.mid === mid) out = s;
      if (s.type === "candidate-pair" && s.nominated) pair = s;
    }
    const shrunk = out?.qualityLimitationReason === "bandwidth" && out.frameHeight < track.getSettings().height * 0.95;
    if (!shrunk || !(pair?.availableOutgoingBitrate >= mode.maxBitrate) || track.readyState === "ended") return;
    wait = Math.min(wait * 2, 60000);
    next = Date.now() + wait;
    await setDegradation(sender, "maintain-resolution");
    await setDegradation(sender, mode.keep);
  }, 2000);
}

const MENUS = { "mic-menu": "btn-mic-menu", "cam-menu": "btn-cam-menu", "screen-menu": "btn-screen" };

/** Open or close a menu above the call controls. Only one is open at a time. */
function toggleMenu(id, show = $(id).classList.contains("hidden")) {
  for (const [menu, button] of Object.entries(MENUS)) {
    const open = show && menu === id;
    $(menu).classList.toggle("hidden", !open);
    $(button).setAttribute("aria-expanded", open);
  }
}
const closeMenus = () => toggleMenu("screen-menu", false);

function onScreenButton() {
  if (screenShare) return stopScreen();
  if (adminScreens && !me.isAdmin) return toast("Only admins can share their screen in this room", true);
  toggleMenu("screen-menu");
}

async function startScreen(mode) {
  if (screenShare) return;
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: {
        width: { max: mode.width },
        height: { max: mode.height },
        frameRate: { ideal: mode.fps, max: mode.fps },
      },
      audio: mode.sound !== false && { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      systemAudio: "include", // offer the sound of the computer, where the browser can
    });
  } catch (e) {
    if (e.name !== "NotAllowedError") toast("Sharing didn't start. Try a window instead of the entire screen, or the other way round", true);
    return; // or cancelled
  }
  if (screenShare || leaving) return stream.getTracks().forEach((t) => t.stop());
  const v = stream.getVideoTracks()[0];
  v.contentHint = mode.hint;
  const tile = createTile(accountPerson(me), { self: true, screen: true });
  tile.video.srcObject = new MediaStream([v]);
  const share = screenShare = { stream, mode, mids: [], trackNames: [], tile };
  tile.tools.prepend(iconButton("Change your stream", ICON.gear, () => streamDialog({ sharing: true, onok: changeScreen }), "tile-tool"));
  toast(stream.getAudioTracks().length ? "You are sharing your screen with its sound" : "You are sharing your screen without sound");
  paintScreenButton();
  v.addEventListener("ended", () => { if (screenShare === share) stopScreen(); });
  // If we are (re)connecting right now, setupSfu publishes it when it is done.
  const client = sfu;
  if (!audioTx || await sfuReady.catch(() => null) !== client) return;
  if (screenShare === share && !share.trackNames.length) publishScreen(client);
}

/** Send the current screen share to the SFU and announce it. */
async function publishScreen(client) {
  const share = screenShare;
  const { mode, stream } = share;
  const n = ++screenCounter;
  const a = stream.getAudioTracks()[0];
  const items = [{
    track: stream.getVideoTracks()[0], kind: "video", trackName: `${selfId}-screen-${n}`, k: "screen",
    encoding: { maxBitrate: mode.maxBitrate, maxFramerate: mode.fps },
    codec: "video/H264", // most graphics cards encode it, which leaves the CPU to the game
    degradationPreference: mode.keep,
  }];
  if (a) items.push({ track: a, kind: "audio", trackName: `${selfId}-screenaudio-${n}`, k: "screen-audio" });
  share.mids = [];
  share.trackNames = items.map((i) => i.trackName);

  try {
    const pushed = await client.pushTracks(items);
    if (client !== sfu) return; // reconnected meanwhile, which publishes it again
    const mids = pushed.map((p) => p.mid);
    if (screenShare !== share) return await client.closeTracks(mids); // stopped meanwhile
    share.mids = mids;
    share.sender = pushed[0].transceiver.sender;
    keepFullSize(pushed[0], items[0].track, share);
    send({
      type: "publish",
      sessionId: client.sessionId,
      tracks: items.map((i) => ({ trackName: i.trackName, kind: i.k })),
    });
  } catch (e) {
    if (client !== sfu || screenShare !== share) return;
    toast(`Screen share failed: ${e.message}`, true);
    stopScreen();
  }
}

/** Use other settings for the screen that is being shared. */
async function changeScreen(mode) {
  const share = screenShare;
  if (!share) return;
  share.mode = mode;
  const track = share.stream.getVideoTracks()[0];
  track.contentHint = mode.hint;
  await track.applyConstraints({ width: { max: mode.width }, height: { max: mode.height }, frameRate: { ideal: mode.fps, max: mode.fps } })
    .catch((e) => console.warn("screen size", e));
  if (share.sender) {
    await setEncoding(share.sender, { maxBitrate: mode.maxBitrate, maxFramerate: mode.fps });
    await setDegradation(share.sender, mode.keep);
  }
  toast("Your stream was changed");
}

function paintScreenButton() {
  const b = $("btn-screen");
  b.classList.toggle("active", !!screenShare);
  b.dataset.label = screenShare ? "Stop" : "Share";
  b.title = b.ariaLabel = (screenShare ? "Stop sharing" : "Share your screen") + hint("screen");
}

async function stopScreen() {
  const s = screenShare;
  if (!s) return;
  screenShare = null;
  paintScreenButton();
  s.stream.getTracks().forEach((t) => t.stop());
  s.tile.remove();
  send({ type: "unpublish", trackNames: s.trackNames });
  if (s.mids.length) await sfu.closeTracks(s.mids).catch((e) => console.warn(e));
}

// ---------------------------------------------------------------- chat over a full screen
/** While a shared screen fills the display, new messages of the room show at its edge for a while. */
function overlayMessage({ conversation, message }) {
  const tile = document.fullscreenElement;
  if (!selfTile || conversation.kind !== "room" || conversation.id !== roomId || !tile?.classList.contains("tile") || !pref("chatOverlay", true)) return;
  const box = tile.querySelector(".overlay-chat") ?? tile.appendChild(h("div", { className: "overlay-chat", role: "status" }));
  const line = h("p", {}, h("strong", {}, message.from.name), ` ${plain(message.text, (id) => social.friend(Number(id))?.name ?? "someone") || "sent a file"}`);
  box.append(line);
  while (box.children.length > 5) box.firstChild.remove();
  setTimeout(() => line.remove(), 9000);
}
live.listen("message", overlayMessage);

// ---------------------------------------------------------------- leave
/** End the call and go back to the lobby, which shows `notice` if there is one. */
let goTo = "/";
function exit(notice) {
  if (leaving) return;
  leaving = true;
  panel.leave();
  mini.close();
  if (notice) {
    sessionStorage.notice = notice;
    sounds.disconnect();
  } else {
    sounds.event("leave");
  }
  ws?.close();
  sfu?.close();
  screenShare?.stream.getTracks().forEach((t) => t.stop());
  local.audio?.stop();
  local.video?.stop();
  // Give the chime time to play before the page navigates away.
  setTimeout(() => location.assign(goTo), notice ? 700 : 450);
}

// ---------------------------------------------------------------- account
let me = null; // { id, email, displayName, isAdmin }
let authMode = "login";
let resetToken = null; // from an emailed link

const AUTH_MODES = {
  login: { title: "Log in", intro: "Use the email and password of your account.", submit: "Log in", other: "register", switch: "Create an account" },
  register: { title: "Create an account", intro: "An admin approves it before you can log in.", submit: "Create account", other: "login", switch: "Back to log in" },
  forgot: { title: "Forgot your password?", intro: "Enter your email to get a link for a new password.", submit: "Send link", other: "login", switch: "Back to log in" },
  reset: { title: "Choose a new password", intro: "You will be logged out on every device.", submit: "Save password", other: "login", switch: "Back to log in" },
};

function setMode(next) {
  authMode = next;
  const m = AUTH_MODES[authMode];
  $("auth-title").textContent = m.title;
  $("auth-intro").textContent = m.intro;
  $("auth-submit").textContent = m.submit;
  $("auth-switch").textContent = m.switch;
  const fields = {
    "auth-email": authMode !== "reset",
    "auth-display": authMode === "register",
    "auth-password": authMode !== "forgot",
  };
  for (const [id, show] of Object.entries(fields)) {
    $(`${id}-row`).classList.toggle("hidden", !show);
    $(id).disabled = !show; // hidden fields must not block the form
    $(id).required = show;
  }
  $("auth-forgot").classList.toggle("hidden", authMode !== "login" && authMode !== "reset");
  const choosing = authMode === "register" || authMode === "reset";
  $("auth-password-label").textContent = authMode === "reset" ? "New password" : "Password";
  $("auth-password").autocomplete = choosing ? "new-password" : "current-password";
  $("auth-password").placeholder = choosing ? "At least 8 characters" : "";
  $("auth-password").minLength = choosing ? 8 : 0;
  $("auth-password").value = "";
  showPassword(false);
  $("auth-error").textContent = $("auth-notice").textContent = "";
  (authMode === "reset" ? $("auth-password") : $("auth-email")).focus();
}

function showPassword(show) {
  $("auth-password").type = show ? "text" : "password";
  $("show-password").textContent = show ? "Hide" : "Show";
  $("show-password").ariaLabel = show ? "Hide password" : "Show password";
}

/** Each returns the mode to show next and a message for it, or nothing when logged in. */
const AUTH_ACTIONS = {
  async login(email, password) {
    showLobby((await api("POST", "/auth/login", { email, password })).user);
  },
  async register(email, password) {
    await api("POST", "/auth/register", { email, password, displayName: $("auth-display").value.trim() });
    return ["login", "Thanks. You can log in once an admin approves your account."];
  },
  async forgot(email) {
    await api("POST", "/auth/forgot", { email });
    return ["login", "If that email has an account, a link is on its way. It works for one hour."];
  },
  async reset(_, password) {
    await api("POST", "/auth/reset", { token: resetToken, password });
    return ["login", "Password changed. Log in with the new one."];
  },
};

function showAuth(message = "", next = "login") {
  me = null;
  live.stop();
  social.clear();
  closeConversation();
  // Turn the camera and mic off while nobody is logged in.
  local.audio?.stop();
  local.video?.stop();
  local.audio = local.video = null;
  for (const id of ["lobby", "admin", "chat-window"]) $(id).classList.add("hidden");
  $("auth").classList.remove("hidden");
  setMode(next);
  $("auth-error").textContent = message;
}

function initAuth() {
  $("show-password").onclick = () => showPassword($("auth-password").type === "password");
  $("auth-switch").onclick = () => setMode(AUTH_MODES[authMode].other);
  $("auth-forgot").onclick = () => setMode("forgot");
  $("auth-form").onsubmit = async (e) => {
    e.preventDefault();
    $("auth-submit").disabled = true;
    $("auth-error").textContent = $("auth-notice").textContent = "";
    try {
      const next = await AUTH_ACTIONS[authMode]($("auth-email").value.trim(), $("auth-password").value);
      $("auth-password").value = "";
      if (next) {
        setMode(next[0]);
        $("auth-notice").textContent = next[1];
      }
    } catch (err) {
      $("auth-error").textContent = err.message;
    } finally {
      $("auth-submit").disabled = false;
    }
  };
}

async function logout() {
  try {
    await api("POST", "/auth/logout");
    showAuth();
  } catch (err) {
    toast(err.message, true);
  }
}

// ---------------------------------------------------------------- lobby
let shownRooms = null; // what is on screen, as JSON
let myRooms = [];
let linkedRoom = Number(location.pathname.match(/^\/room\/(\d+)/)?.[1]) || null; // from a room link
let joining = false;
let conversation = null; // the chat that is open in the lobby

function greeting(name) {
  const hour = new Date().getHours();
  const time = hour < 12 ? "morning" : hour < 18 ? "afternoon" : "evening";
  return `Good ${time}, ${name.trim().split(/\s+/)[0]}`;
}

const accountPerson = (user) => ({ name: user.displayName, userId: user.id, avatar: user.avatar });

/** The signed-in account in the lobby header, the greeting and (in a call) the own tile. */
function showAccount(user) {
  me = user;
  const shown = user.status === "invisible" ? "offline" : user.status;
  $("me").replaceChildren(presenceAvatar(accountPerson(user), shown), h("strong", {}, user.displayName));
  $("me").ariaLabel = `${user.displayName}, ${STATUS[user.status]}. Change status or log out`;
  $("greeting").textContent = greeting(user.displayName);
  selfTile?.setPerson(accountPerson(user));
}

async function setStatus(status) {
  try {
    showAccount((await api("PATCH", "/me", { status })).user);
    toast(status === "invisible" ? "Your friends see you as offline" : `Your status is ${STATUS[status].toLowerCase()}`);
  } catch (e) { toast(e.message, true); }
}

/** The account menu, in the lobby header. */
const accountMenu = () => openMenu($("me"), [
  ...["online", "idle", "busy", "dnd", "invisible"].map((s) => [`${me.status === s ? "✓ " : ""}${STATUS[s]}`, () => setStatus(s)]),
  ["Edit profile", () => openSettings("profile")],
  me.isAdmin && ["Admin panel", () => showAdmin(true)],
  ["Log out", logout, true],
]);

function showLobby(user) {
  showAccount(user);
  $("rooms").replaceChildren(...[1, 2].map(() => h("div", { className: "skeleton" }))); // until they load
  $("open-admin").classList.toggle("hidden", !user.isAdmin);
  $("auth").classList.add("hidden");
  $("lobby").classList.remove("hidden");
  $("lobby-error").textContent = sessionStorage.notice ?? "";
  delete sessionStorage.notice;
  shownRooms = null;
  setView(!linkedRoom && pref("startView", "rooms") === "friends" ? "friends" : "rooms");
  live.start();
  loadRooms();
  initMedia();
}

/** The lobby shows the rooms or the people. A chat opens beside them, or over them on a phone. */
function setView(view) {
  $("lobby-shell").dataset.view = view;
  for (const b of document.querySelectorAll("#lobby-tabs button")) {
    if (b.dataset.view === view) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  }
}

function openConversation(c) {
  if (selfTile) { // during a call the chats are in the side panel
    if (c.kind === "room" && c.id === roomId) panel.open("chat");
    else panel.direct(c);
    return;
  }
  if (conversation?.kind === c.kind && conversation.id === c.id) return conversation.input.focus();
  if (!conversation) history.pushState({ chat: true }, ""); // so the back button closes it
  conversation?.close();
  conversation = new ChatView(c, { onback: () => history.back() });
  $("lobby-chat").replaceChildren(conversation.el);
  $("lobby-shell").dataset.chat = c.kind;
  conversation.open();
  if (matchMedia("(pointer: fine)").matches) conversation.input.focus();
}

function closeConversation() {
  if (!conversation) return;
  conversation.close();
  conversation = null;
  delete $("lobby-shell").dataset.chat;
}

/** Fetch and show the rooms. Runs every few seconds while the lobby is open. */
async function loadRooms() {
  let rooms;
  try {
    ({ rooms } = await api("GET", "/rooms"));
  } catch (err) {
    if (err.status !== 401 && shownRooms === null) {
      $("rooms").replaceChildren(h("div", { className: "empty-state" }, h("strong", {}, "Your rooms could not be loaded"),
        h("span", {}, err.message), h("button", { type: "button", className: "ghost", onclick: loadRooms }, "Try again")));
    }
    return;
  }
  if (linkedRoom && !rooms.some((r) => r.id === linkedRoom)) {
    $("lobby-error").textContent ||= "That room doesn't exist, or you haven't been added to it.";
    linkedRoom = null;
  }
  myRooms = rooms;
  drawRooms();
}

function drawRooms() {
  const json = JSON.stringify([myRooms, myRooms.map((r) => social.unread("room", r.id))]);
  if (json === shownRooms || joining) return;
  if ($("rooms").querySelector(":active")) return setTimeout(drawRooms, 150); // or the click that is going on would be lost
  shownRooms = json;
  const focused = [...$("rooms").querySelectorAll("button")].indexOf(document.activeElement);
  const live = myRooms.filter((r) => r.people.length);
  const quiet = myRooms.filter((r) => !r.people.length);
  const n = live.reduce((sum, r) => sum + r.people.length, 0);
  $("who-is-here").textContent = n ? `${n} ${n === 1 ? "person is" : "people are"} in a call right now.` : "Nobody is in a call yet. Join a room to start one.";
  $("rooms").replaceChildren(...(myRooms.length ? [...live.map(liveRoom), quiet.length > 0 && h("ul", { className: "quiet-rooms" }, ...quiet.map(quietRoom))].filter(Boolean) : [
    h("div", { className: "empty-state" },
      h("strong", {}, "No rooms yet"),
      h("span", {}, me.isAdmin ? "Add the first one in the admin panel." : "You haven't been added to a room yet. Ask an admin."),
      me.isAdmin && h("button", { type: "button", className: "ghost", onclick: () => showAdmin(true) }, "Open the admin panel")),
  ]));
  if (focused >= 0) $("rooms").querySelectorAll("button")[focused]?.focus();
}

function roomButtons(room, main) {
  const unread = social.unread("room", room.id);
  return h("div", { className: "room-actions" },
    h("button", { type: "button", className: "ghost", onclick: () => openConversation({ kind: "room", id: room.id, name: room.name }), ariaLabel: `Chat of ${room.name}${unread ? `, ${unread} unread` : ""}` },
      "Chat", unread > 0 && h("span", { className: "count-badge" }, unread > 99 ? "99+" : String(unread))),
    h("button", { type: "button", className: main ? "primary" : "ghost", onclick: () => enterFromLobby(room), ariaLabel: `Join ${room.name}` }, "Join"));
}

/** A room with people in it: large, lit, with their faces. */
function liveRoom(room) {
  const shown = room.people.slice(0, 7);
  const more = room.people.length - shown.length;
  return h("article", { className: "live-room" + (room.id === linkedRoom ? " linked" : ""), ariaLabel: room.name },
    h("h2", {}, room.name),
    h("ul", { className: "faces" },
      ...shown.map((p) => h("li", {}, avatar(p), h("span", { className: "face-name" }, p.name))),
      more > 0 && h("li", {}, h("span", { className: "mini-avatar plain" }, `+${more}`), h("span", { className: "face-name" }, "more"))),
    roomButtons(room, true));
}

const quietRoom = (room) => h("li", { className: room.id === linkedRoom ? "linked" : "" }, h("h2", {}, room.name), roomButtons(room, room.id === linkedRoom));

async function enterFromLobby(room) {
  if (joining || selfTile) return;
  joining = true;
  const boxes = $("rooms").querySelectorAll("button");
  boxes.forEach((b) => { b.disabled = true; });
  $("lobby-error").textContent = "";
  sounds.unlock(); // inside the click, so the browser allows audio
  try {
    await joinCall(room);
  } catch (err) {
    console.error(err);
    boxes.forEach((b) => { b.disabled = false; });
    joining = false;
    if (err.status !== 401) $("lobby-error").textContent = err.message;
  }
}

/** Go to a room from a friend, an invitation or a notification. */
function joinRoom(id) {
  if (selfTile) {
    if (id === roomId) return;
    goTo = `/room/${id}`; // leaves this call; the lobby then shows that room first
    return exit();
  }
  const room = myRooms.find((r) => r.id === id);
  if (!room) return toast("You don't have access to that room anymore", true);
  closeConversation();
  enterFromLobby(room);
}

function openTarget({ kind, id, name }) {
  if (kind === "join") joinRoom(id);
  else if (kind === "friends") { if (selfTile) panel.open("friends"); else setView("friends"); }
  else openConversation({ kind, id, name });
}

/** /chat/room/3 or /chat/dm/7: one conversation in its own window. */
async function showChatWindow(kind, id) {
  notify.quiet = () => true; // the main window does that already
  $("auth").classList.add("hidden");
  const box = $("chat-window");
  box.classList.remove("hidden");
  try {
    const name = kind === "room" ? (await api("GET", "/rooms")).rooms.find((r) => r.id === id)?.name : (await api("GET", `/users/${id}`)).name;
    if (!name) throw new Error("That conversation doesn't exist, or you haven't been added to it.");
    document.title = `${name}, BVC`;
    const view = new ChatView({ kind, id, name }, { popout: false });
    box.replaceChildren(view.el);
    live.start();
    view.open();
    window.addEventListener("pagehide", () => view.close());
  } catch (e) {
    box.replaceChildren(h("p", { className: "error" }, e.message));
  }
}

/** Open or close the admin panel, from the rooms or during a call. */
async function showAdmin(show) {
  const inCall = !!selfTile;
  if (show) {
    try {
      await openAdmin(me);
    } catch (err) {
      if (inCall) toast(err.message, true);
      else $("lobby-error").textContent = err.message;
      return;
    }
  }
  $("admin").classList.toggle("hidden", !show);
  $(inCall ? "stage" : "lobby").classList.toggle("hidden", show);
  $("call-admin").classList.toggle("active", show);
  if (!show && !inCall) loadRooms();
}

async function start() {
  initLobby();
  initAuth();
  if (location.pathname === "/reset" && location.hash) {
    resetToken = location.hash.slice(1);
    history.replaceState(null, "", "/"); // keep the token out of the history
    return showAuth("", "reset");
  }
  const chat = location.pathname.match(/^\/chat\/(room|dm)\/(\d+)$/);
  try {
    const { user } = await api("GET", "/auth/me");
    if (chat) {
      me = user;
      return showChatWindow(chat[1], Number(chat[2]));
    }
    showLobby(user);
  } catch (err) {
    const notice = sessionStorage.notice ?? "";
    delete sessionStorage.notice;
    showAuth(err.status === 401 ? notice : err.message);
  }
}

// ---------------------------------------------------------------- microphone settings
/** Apply echo cancellation, noise suppression and gain changes to the open microphone. */
async function applyMicProcessing() {
  const track = local.audio;
  if (!track) return;
  await track.applyConstraints(audioProcessing()).catch((e) => console.warn("applyConstraints", e));
  const now = track.getSettings();
  const wanted = audioProcessing();
  // Some browsers ignore applyConstraints on a running microphone. Opening it again always works.
  if (Object.keys(wanted).some((k) => now[k] !== undefined && now[k] !== wanted[k])) {
    await chooseDevice("audio", now.deviceId, { force: true });
  }
}

/** While muted, warn when the microphone hears speech. Everything stays on this device. */
const mutedWatch = {
  timer: 0, of: null, probe: null, src: null, analyser: null, buf: null, loud: 0, warnedAt: 0,

  start() {
    clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(), 150);
  },

  stop() {
    this.probe?.stop(); // the copy only; the real microphone stays open
    this.src?.disconnect();
    this.of = this.probe = this.src = this.analyser = null;
    this.loud = 0;
  },

  tick() {
    const ctx = sounds.ctx;
    if (prefs.micOn || !local.audio || !ctx || !pref("mutedWarning", true)) return this.stop();
    if (this.of !== local.audio) {
      this.stop();
      // A copy of a muted track is muted too, so switch the copy on.
      this.probe = local.audio.clone();
      this.probe.enabled = true;
      this.of = local.audio;
      this.analyser = ctx.createAnalyser();
      this.analyser.fftSize = 1024;
      this.buf = new Float32Array(this.analyser.fftSize);
      this.src = ctx.createMediaStreamSource(new MediaStream([this.probe]));
      this.src.connect(this.analyser); // not connected to the speakers
    }
    this.analyser.getFloatTimeDomainData(this.buf);
    const rms = Math.sqrt(this.buf.reduce((s, v) => s + v * v, 0) / this.buf.length);
    this.loud = rms > 0.04 ? this.loud + 1 : Math.max(0, this.loud - 0.5); // speech has short pauses
    if (this.loud >= 5 && Date.now() - this.warnedAt > 20000) { // about 0.75 s of speech
      this.warnedAt = Date.now();
      toast("You are muted, so nobody hears you", true, { label: "Unmute", run: () => { if (!prefs.micOn) toggleMic(); } });
    }
  },
};

// ---------------------------------------------------------------- deafen
let micBeforeDeafen = false;

function paintDeafen() {
  const on = mixer.deafened;
  const button = $("btn-deafen");
  button.innerHTML = on ? ICON.headphonesOff : ICON.headphones;
  button.dataset.label = on ? "Hear" : "Deafen";
  button.classList.toggle("off", on);
  button.setAttribute("aria-pressed", String(on));
  button.title = button.ariaLabel = (on ? "Hear everyone again" : "Deafen: hear nobody") + hint("deafen");
  $("deafened").classList.toggle("hidden", !on);
  mini.paint();
}

/** Deafen stops all sound coming in. Muting the microphone is separate, unless the setting joins them. */
async function toggleDeafen() {
  const on = !mixer.deafened;
  mixer.setDeafened(on);
  if (pref("deafenMutesMic", false)) {
    if (on) {
      micBeforeDeafen = prefs.micOn;
      if (prefs.micOn) await toggleMic();
    } else {
      if (micBeforeDeafen && !prefs.micOn) await toggleMic();
      micBeforeDeafen = false;
    }
  }
  sendState();
  renderMediaButtons();
}

// ---------------------------------------------------------------- full screen and picture in picture
function addScreenTools(box, tile, video) {
  const tool = (label, icon, onclick) => {
    const b = h("button", { type: "button", className: "tile-tool", title: label, ariaLabel: label, onclick });
    b.innerHTML = icon;
    box.append(b);
  };
  tool("Full screen", ICON.fullscreen, () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else if (tile.requestFullscreen) tile.requestFullscreen().catch(() => toast("Full screen is not available here", true));
    else video.webkitEnterFullscreen?.(); // iPhone
  });
  if (document.pictureInPictureEnabled) {
    tool("Picture in picture", ICON.pip, () => {
      if (document.pictureInPictureElement === video) document.exitPictureInPicture();
      else video.requestPictureInPicture().catch(() => toast("Picture in picture is not available here", true));
    });
  }
}

const canShare = !!navigator.mediaDevices?.getDisplayMedia; // phones can't, from a web page

/** What a shortcut, the mini window or the desktop app can ask for. */
const COMMANDS = {
  mic: toggleMic, cam: toggleCam, deafen: toggleDeafen, layout: nextLayout,
  panel: () => panel.toggle(),
  screen: () => { if (canShare) onScreenButton(); },
};

/** The layout menu in the call header. */
function layoutMenu(button) {
  openMenu(button, [
    ...LAYOUTS.map(([id, label]) => [`${layoutNow() === id ? "✓ " : ""}${label}`, () => chooseLayout(id)]),
    ["More view settings", () => openSettings("view")],
    mini.supported && [mini.win ? "Close the mini window" : "Open the mini window", () => mini.toggle()],
  ]);
}

/** One place for everything a changed setting has to do. */
function prefChanged(key) {
  if (["hideCameras", "saveData", "selfView", "mirror", "gridCols", "spatial", "layout"].includes(key)) applyLayout();
  if (["saveData", "lowCpu", "camHeight", "camFps", "camBlur"].includes(key)) applyCamera();
  if (key === "voiceOnly") mixer.setVoiceOnly(pref("voiceOnly", false));
  if (key === "lowCpu") document.documentElement.dataset.effects = pref("lowCpu", false) || pref("reduceEffects", false) ? "reduced" : "";
  if (key === "compactChat") document.querySelectorAll(".chat-view").forEach((v) => v.classList.toggle("compact", pref("compactChat", false)));
  if (key === "hotkeys") { renderMediaButtons(); paintDeafen(); paintScreenButton(); $("btn-chat").title = `Chat and people${hint("panel")}`; }
}

function initLobby() {
  initTheme();
  $("btn-screen").innerHTML = ICON.screen;
  $("btn-screen").parentElement.classList.toggle("hidden", !canShare);
  $("btn-chat").insertAdjacentHTML("afterbegin", ICON.chat);
  $("btn-leave").innerHTML = ICON.leave;
  $("copy-link").insertAdjacentHTML("afterbegin", ICON.link);
  $("call-admin").insertAdjacentHTML("afterbegin", ICON.admin);
  $("call-layout").innerHTML = ICON.layout;
  $("side-close").innerHTML = ICON.close;
  for (const id of ["open-settings", "call-settings"]) $(id).innerHTML = ICON.gear;
  for (const b of document.querySelectorAll(".bell")) {
    b.insertAdjacentHTML("afterbegin", ICON.bell);
    b.onclick = openNotifications;
  }

  Object.assign(social, { me: () => me, hooks: { openChat: openConversation, joinRoom, currentRoom: () => (selfTile ? roomId : null), rooms: () => myRooms } });
  social.watchers.add(() => { if (shownRooms !== null && !selfTile) drawRooms(); });
  notify.quiet = () => me?.status === "dnd";
  notify.open = openTarget;
  live.busy = () => !!selfTile;
  friendsList($("friends-list"));
  friendStrip($("strip"), () => setView("friends"));
  $("add-friend").onclick = addFriendDialog;
  $("me").onclick = accountMenu;
  for (const b of document.querySelectorAll("#lobby-tabs button")) b.onclick = () => setView(b.dataset.view);
  window.addEventListener("popstate", closeConversation);
  // A login that ended: the lobby goes back to the login page. A call is told by its own socket.
  window.addEventListener("bvc-logged-out", () => { if (me && !selfTile) showAuth("Your login has ended. Please log in again."); });

  panel.init();
  panel.people = peopleNow;
  panel.onchange = updateLayout;
  activities.send = send;
  activities.me = () => me;
  mini.people = peopleNow;
  mini.actions = { mic: toggleMic, deafen: toggleDeafen, leave: () => exit(), micOn: () => prefs.micOn && !!local.audio, deafened: () => mixer.deafened };
  quality.client = () => sfu;
  quality.onlevel = (level) => { paintSignal($("call-quality"), level); send({ type: "quality", level }); panel.refreshPeople(); };
  quality.onvideo = showVideoSize;
  quality.onslow = () => toast("This device can't keep up with sending video", true, { label: "Use less", run: () => { setPref("lowCpu", true); prefChanged("lowCpu"); } });
  paintSignal($("call-quality"), 0);
  $("call-quality").onclick = () => quality.open();
  $("call-layout").onclick = () => layoutMenu($("call-layout"));
  mixer.voiceOnly = pref("voiceOnly", false);
  applyBackground();
  applyLayout();
  prefChanged("hotkeys");
  volumePopover.init({ vol: ICON.volume, volOff: ICON.volumeOff });
  initPushToTalk();
  mixer.listeners.add(paintDeafen);
  paintDeafen();
  initSettings({
    account: () => me,
    setAccount: showAccount,
    micTrack: () => local.audio,
    context: () => { sounds.unlock(); return sounds.ctx; },
    micProcessingChanged: applyMicProcessing,
    prepareMic: () => { sounds.unlock(); return mic.prepare(); },
    pushToTalk: () => ptt.cfg,
    setPushToTalk: (cfg) => {
      savePtt(cfg);
      ptt.setConfig(cfg);
      if (local.audio) local.audio.enabled = micLive();
      renderMediaButtons();
    },
    playBack,
    prefChanged,
    camera: () => local.video,
    setTheme: chooseTheme,
  });
  $("open-settings").onclick = $("call-settings").onclick = () => openSettings();
  $("btn-deafen").onclick = toggleDeafen;

  setInterval(() => {
    if (!document.hidden && !$("lobby").classList.contains("hidden")) loadRooms();
  }, 5000);
  $("open-admin").onclick = () => showAdmin(true);
  $("close-admin").onclick = () => showAdmin(false);
  $("call-admin").onclick = () => showAdmin($("admin").classList.contains("hidden"));

  $("preview-mic").onclick = toggleMic;
  initMicButton();
  $("preview-cam").onclick = $("btn-cam").onclick = toggleCam;
  $("btn-screen").onclick = onScreenButton;
  for (const b of $("screen-menu").querySelectorAll("button")) {
    b.onclick = () => {
      closeMenus();
      if (b.dataset.mode === "custom") streamDialog({ sharing: false, onok: startScreen });
      else startScreen(SCREEN_MODES[b.dataset.mode]);
    };
  }
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".ctl-group")) closeMenus();
  });
  for (const [kind, { menu }] of Object.entries(DEVICES)) {
    const arrow = $(MENUS[menu]);
    arrow.innerHTML = ICON.arrow;
    arrow.onclick = async () => {
      if ($(menu).classList.contains("hidden")) await renderDevices(kind);
      toggleMenu(menu);
    };
    // Keep an open list up to date when something is plugged in or out.
    navigator.mediaDevices?.addEventListener("devicechange", () => {
      if (!$(menu).classList.contains("hidden")) renderDevices(kind);
    });
  }
  navigator.mediaDevices?.addEventListener("devicechange", () => {
    if (selfTile) updateSpeaker().catch((e) => console.warn("speaker", e));
  });
  $("btn-chat").onclick = () => panel.toggle();
  $("btn-leave").onclick = () => {
    sounds.unlock();
    exit();
  };
  $("copy-link").onclick = async () => {
    try {
      await navigator.clipboard.writeText(`${location.origin}/room/${roomId}`);
      toast("Link copied. It works for people who were added to this room");
    } catch { toast("Copying is not allowed here. Copy the address of this page instead", true); }
  };

  document.addEventListener("keydown", (e) => {
    if ($("call").classList.contains("hidden")) return;
    if (e.key === "Escape") { closeMenus(); volumePopover.close(); }
    if (e.repeat || isTyping(e.target) || document.querySelector("dialog[open], .menu")) return;
    const action = actionOf(e);
    if (!action) return;
    e.preventDefault();
    COMMANDS[action]();
  });
  window.addEventListener("beforeunload", () => { leaving = true; });

  renderMediaButtons();
}

/** The microphone button. With push to talk on a touch screen, holding the button is the key. */
function initMicButton() {
  const b = $("btn-mic");
  let held = false;
  b.onpointerdown = (e) => {
    if (!ptt.active || e.pointerType === "mouse" || !prefs.micOn) return;
    held = true;
    b.setPointerCapture(e.pointerId);
    ptt.press();
  };
  b.onpointerup = b.onpointercancel = () => { if (held) ptt.release(); };
  b.oncontextmenu = (e) => { if (ptt.active) e.preventDefault(); }; // a long press on Android
  b.onclick = () => { if (held) held = false; else toggleMic(); };
}

/** Size and frame rate on the tile of a shared screen. */
function showVideoSize(mid, { width, height, fps }) {
  const text = height ? `${height}p, ${fps} fps` : "";
  if (screenShare?.mids[0] === mid) return screenShare.tile.setSize(text);
  const m = midMap.get(mid);
  if (m?.kind === "screen") peers.get(m.peerId)?.screenTile?.setSize(text);
}

// The desktop app calls this for its tray menu and for shortcuts that work in other windows.
// It only offers what the buttons on the page do.
window.bvcShell = {
  command(name) { if (selfTile && Object.hasOwn(COMMANDS, name)) COMMANDS[name](); },
  talk(down) { if (selfTile && ptt.active) { if (down) ptt.press(); else ptt.release(); } },
};

async function initMedia() {
  // Ask for both devices up front; whatever is granted is reused in the call. One after the other:
  // the Android app loses the first question when it gets two at once.
  local.audio = await acquire("audio");
  local.video = prefs.camOn ? await acquire("video") : null;
  if (!local.audio) prefs.micOn = false;
  if (!local.video) prefs.camOn = false;
  if (local.audio) local.audio.enabled = micLive();
  renderMediaButtons();
}

start();
