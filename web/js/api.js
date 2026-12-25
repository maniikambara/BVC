// Small helpers shared by the pages: backend requests, toasts, dialogs.

// Empty means the server this page came from. Set it before loading to use another one.
export const API_BASE = window.CALLAPP_API_BASE ?? "";

export const $ = (id) => document.getElementById(id);

/** Call the backend. Errors have a readable `message`, and `status` if the server answered. */
export async function api(method, path, body, timeout = 15000) {
  let res;
  try {
    res = await fetch(`${API_BASE}/api${path}`, {
      method,
      headers: body ? { "Content-Type": body instanceof Blob ? body.type : "application/json" } : {},
      body: body instanceof Blob ? body : body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeout), // a dropped network can leave requests hanging
    });
  } catch (e) {
    throw new Error("Could not reach the server. Check your connection", { cause: e });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && path !== "/auth/me" && path !== "/auth/login") window.dispatchEvent(new Event("bvc-logged-out"));
    const err = new Error(data.errorDescription || `Server error ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

/**
 * A short message at the top. `action` is { label, run }: a button next to the text, which also
 * keeps the message longer. Pointing at it stops the clock.
 */
export function toast(text, isError = false, action = null) {
  const el = h("div", { className: "toast" + (isError ? " err" : "") }, h("span", {}, text));
  let timer;
  const close = () => { clearTimeout(timer); el.remove(); };
  const later = () => { timer = setTimeout(close, action ? 9000 : isError ? 6000 : 3600); };
  if (action) {
    el.append(h("button", { type: "button", className: "ghost small", onclick: () => { close(); action.run(); } }, action.label));
    el.classList.add("has-action");
  }
  el.onpointerenter = el.onfocusin = () => clearTimeout(timer);
  el.onpointerleave = el.onfocusout = later;
  const box = $("toasts");
  while (box.children.length >= 3) box.firstChild.remove();
  box.append(el);
  later();
}

/** Create an element: h("button", { className: "ghost", onclick }, "Text", child, ...) */
export function h(tag, props = {}, ...children) {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...children.filter((c) => c != null && c !== false));
  return el;
}

/** The same name always gets the same colour. */
export function hueFor(name) {
  let hue = 0;
  for (const c of name) hue = (hue * 31 + c.charCodeAt(0)) % 360;
  return hue;
}
const colorFor = (name) => `hsl(${hueFor(name)} 55% 45%)`;

/** A button that shows an icon. The label is its name for screen readers and its tooltip. */
export function iconButton(label, icon, onclick, className = "ghost icon-only") {
  const b = h("button", { type: "button", className, title: label, ariaLabel: label, onclick });
  b.innerHTML = icon;
  return b;
}

export const initial = (name) => ([...name.trim()][0] || "?").toUpperCase();

export const avatarUrl = (userId, version) => `${API_BASE}/api/users/${userId}/avatar?v=${version}`;

/**
 * A person is { name, userId, avatar }. Servers and old callers also say `username`, or give just
 * the name as text.
 */
export const personOf = (p) => (typeof p === "string" ? { name: p } : { ...p, name: p.name ?? p.username ?? p.displayName });

/** Put the picture over the letter once it has loaded, so a missing picture never shows as broken. */
export function paintAvatar(el, person) {
  const { userId, avatar: version } = personOf(person);
  el.style.backgroundImage = "";
  el.classList.remove("has-picture");
  if (!version) return;
  const url = avatarUrl(userId, version);
  const probe = new Image();
  probe.onload = () => {
    if (el.dataset.version === String(version)) { // the person may have changed it meanwhile
      el.style.backgroundImage = `url("${url}")`;
      el.classList.add("has-picture");
    }
  };
  el.dataset.version = version;
  probe.src = url;
}

/** Fill `el` with a person's letter on their colour, then with their picture if they have one. */
export function setAvatar(el, person) {
  const p = personOf(person);
  el.textContent = initial(p.name);
  el.style.backgroundColor = colorFor(p.name);
  paintAvatar(el, p);
}

/** Small round picture: the picture of a person, or the first letter of their name on their colour. */
export function avatar(person) {
  const el = h("span", { className: "mini-avatar", ariaHidden: "true" });
  setAvatar(el, person);
  return el;
}

/**
 * Ask for confirmation, or for a text when `input` is given.
 * Resolves to the text (or true), or null when cancelled.
 */
export function ask({ title, text = "", ok = "OK", danger = false, input, keepSpaces = false }) {
  return new Promise((resolve) => {
    const field = input && h("input", { required: true, ariaLabel: title, ...input });
    const cancel = h("button", { type: "button", className: "ghost", onclick: () => dialog.close() }, "Cancel");
    const form = h("form", { method: "dialog", className: "join-form" },
      h("h2", {}, title),
      text && h("p", { className: "muted" }, text),
      field,
      h("div", { className: "row end" }, cancel, h("button", { className: danger ? "primary danger" : "primary" }, ok)));
    let answer = null;
    form.onsubmit = () => { answer = !field ? true : keepSpaces ? field.value : field.value.trim(); };
    const dialog = h("dialog", {}, form);
    dialog.onclose = () => {
      dialog.remove();
      resolve(answer || null);
    };
    document.body.append(dialog);
    dialog.showModal();
    if (danger && !field) cancel.focus();
  });
}
