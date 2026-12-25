// How a screen is shared: the ready-made choices, and the dialog for people who want their own.
import { h } from "./api.js";
import { pref, setPref } from "./prefs.js";
import { sheet } from "./social.js";

// `hint` tells the encoder what it is looking at. `keep` is its degradationPreference for slow
// connections: "balanced" stays near the full frame rate by shrinking the picture (games), and
// "maintain-resolution" gives up frame rate instead (text).
export const SCREEN_MODES = {
  game: { width: 1920, height: 1080, fps: 60, maxBitrate: 8_000_000, hint: "motion", keep: "balanced" },
  light: { width: 1280, height: 720, fps: 60, maxBitrate: 4_000_000, hint: "motion", keep: "balanced" },
  text: { width: 2560, height: 1440, fps: 30, maxBitrate: 5_000_000, hint: "detail", keep: "maintain-resolution" },
};

const SIZES = { 720: [1280, 720], 1080: [1920, 1080], 1440: [2560, 1440], full: [7680, 4320] };
const STANDARD = { size: "1080", fps: 60, mbps: 0, look: "motion", sound: true };

/** A bitrate that suits the size and frame rate, in Mbps. 0.065 bits per pixel suits games with H.264. */
export function suggestedMbps({ size, fps, look }) {
  const [w, hgt] = SIZES[size === "full" ? 1440 : size];
  const perPixel = look === "motion" ? 0.065 : 0.045;
  return Math.max(1.5, Math.round((w * hgt * fps * perPixel) / 500_000) / 2);
}

export const streamSettings = () => ({ ...STANDARD, ...pref("stream", {}) });

export function customMode(s = streamSettings()) {
  const [width, height] = SIZES[s.size] ?? SIZES[1080];
  return {
    width, height, fps: s.fps, maxBitrate: Math.round((s.mbps || suggestedMbps(s)) * 1_000_000),
    hint: s.look, keep: s.look === "motion" ? "balanced" : "maintain-resolution", sound: s.sound,
  };
}

/** `sharing`: the changes apply to the running share, so choosing sound is no longer possible. */
export function streamDialog({ sharing, onok }) {
  const s = streamSettings();
  const { dialog, body } = sheet(sharing ? "Change your stream" : "Your own stream settings");
  const pick = (label, key, options, help) => {
    const select = h("select", { id: `stream-${key}` }, ...options.map(([value, text]) => h("option", { value }, text)));
    select.value = s[key];
    select.onchange = () => { s[key] = key === "size" || key === "look" ? select.value : +select.value; paint(); };
    return h("div", { className: "setting" }, h("label", { className: "setting-text", htmlFor: select.id }, h("strong", {}, label), help && h("span", { className: "muted small" }, help)), select);
  };
  const rate = h("input", { type: "range", min: 0, max: 20, step: 0.5, value: s.mbps, ariaLabel: "Bitrate" });
  const rateText = h("span", { className: "setting-value wide" });
  const note = h("p", { className: "muted small" });
  const paint = () => {
    const mbps = s.mbps || suggestedMbps(s);
    rate.style.setProperty("--value", `${(s.mbps / 20) * 100}%`);
    rateText.textContent = s.mbps ? `${s.mbps} Mbps` : `Automatic (${mbps} Mbps)`;
    note.textContent = `Needs about ${mbps} Mbps of upload. The picture gets smaller or slower by itself when the connection can't keep up.`;
  };
  rate.oninput = () => { s.mbps = +rate.value; paint(); };
  const sound = h("input", { type: "checkbox", className: "switch", checked: s.sound, disabled: sharing, id: "stream-sound" });
  sound.onchange = () => { s.sound = sound.checked; };
  body.append(
    pick("What you share", "look", [["motion", "Games and video"], ["detail", "Text and apps"]], "Games stay smooth, text stays sharp."),
    pick("Largest size", "size", [["720", "720p"], ["1080", "1080p"], ["1440", "1440p"], ["full", "Same as the screen"]]),
    pick("Frames per second", "fps", [[15, "15"], [30, "30"], [60, "60"]]),
    h("div", { className: "setting" }, h("div", { className: "setting-text" }, h("strong", {}, "Bitrate"), h("span", { className: "muted small" }, "All the way left chooses for you.")), h("div", { className: "slider-row" }, rate, rateText)),
    h("div", { className: "setting" }, h("label", { className: "setting-text", htmlFor: "stream-sound" }, h("strong", {}, "Share the sound too"),
      h("span", { className: "muted small" }, sharing ? "Can only be chosen when a share starts." : "Your browser asks again in its own window.")), sound),
    note,
    h("details", { className: "tips" }, h("summary", {}, "Tips for a good picture"), h("ul", {},
      h("li", {}, "Set the game to borderless window. Exclusive full screen often shows as black."),
      h("li", {}, "For the sound of a game on Windows, share the entire screen. A single window carries no sound; a browser tab does."),
      h("li", {}, "Limit the game's own frame rate, so the graphics card has room to encode."),
      h("li", {}, "Turn on hardware acceleration in the browser settings."))),
    h("div", { className: "row end" }, h("button", { type: "button", className: "ghost", onclick: () => dialog.close() }, "Cancel"),
      h("button", { type: "button", className: "primary", onclick: () => {
        setPref("stream", s);
        dialog.close();
        onok(customMode(s)); // inside the click, or the browser refuses to ask for the screen
      } }, sharing ? "Apply" : "Choose what to share")));
  paint();
}
