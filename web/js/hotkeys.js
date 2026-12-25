// Keyboard shortcuts of a call, which people can change. Push to talk has its own key (mic.js).
import { describeKey, loadPtt } from "./mic.js";
import { pref, setPref } from "./prefs.js";

const key = (code, ctrl = false, alt = false, shift = false) => ({ code, ctrl, alt, shift });

/** [action, title, key until something is chosen] */
export const ACTIONS = [
  ["mic", "Mute or unmute", key("KeyM")],
  ["cam", "Camera on or off", key("KeyV")],
  ["deafen", "Deafen", key("KeyD")],
  ["panel", "Open or close the chat", key("KeyC")],
  ["screen", "Share or stop sharing", key("KeyS")],
  ["layout", "Next layout", key("KeyL")],
];

const same = (a, b) => a && b && a.code === b.code && !a.ctrl === !b.ctrl && !a.alt === !b.alt && !a.shift === !b.shift;

/** The key of an action, or null when it was switched off. */
export const hotkey = (action) => pref(`hotkey.${action}`, ACTIONS.find(([a]) => a === action)[2]);
export const setHotkey = (action, k) => setPref(`hotkey.${action}`, k);
export const resetHotkeys = () => ACTIONS.forEach(([a]) => setPref(`hotkey.${a}`, undefined));
export const hotkeyName = (action) => { const k = hotkey(action); return k ? describeKey(k) : ""; };
/** " (M)" after a label, or nothing without a key. */
export const hint = (action) => { const n = hotkeyName(action); return n ? ` (${n})` : ""; };

/** Why a key can't be used for `action` ("ptt" for push to talk), or null. */
export function conflict(k, action) {
  if (["Escape", "Tab", "Enter", "Space", "MetaLeft", "MetaRight"].includes(k.code) && !(action === "ptt" && k.code === "Space")) return "That key is needed to use the page";
  if (/^(Shift|Control|Alt)(Left|Right)$/.test(k.code)) return "Choose a key together with it, not only a modifier";
  if (k.ctrl && !k.alt && !k.shift && /^Key[ACFNPRTVWXZ]$/.test(k.code)) return "The browser uses that shortcut itself";
  const taken = ACTIONS.find(([a]) => a !== action && same(hotkey(a), k));
  if (taken) return `That key is already used for "${taken[1]}"`;
  const ptt = loadPtt();
  if (action !== "ptt" && ptt.mode !== "off" && same(ptt, k)) return "That key is already used for push to talk";
  return null;
}

/** The action of a key press, or undefined. */
export const actionOf = (e) => ACTIONS.find(([a]) => same(hotkey(a), { code: e.code, ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey }))?.[0];
