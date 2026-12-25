// Friends, requests, profile cards, the notification list, and how many messages are unread.
import { $, api, ask, avatar, h, iconButton, setAvatar, toast } from "./api.js";
import { ICON } from "./icons.js";
import { live } from "./live.js";
import { LEVELS, levelOf, notify, setLevel } from "./notify.js";
import { pref } from "./prefs.js";
import { plain } from "./format.js";

export const STATUS = {
  online: "Online", idle: "Away", busy: "Busy", dnd: "Do not disturb", invisible: "Invisible", offline: "Offline",
};

/** What the page knows about other people. Changes call everyone in `watchers`. */
export const social = {
  me: () => null,
  hooks: {}, // app.js: openChat({ kind, id, name }), joinRoom(id), currentRoom(), rooms()
  friends: [], incoming: [], outgoing: [], blocked: [],
  rooms: new Map(), // room id -> unread
  direct: [], // conversations, newest first
  items: [], // notifications
  loaded: false,
  failed: "",
  watchers: new Set(),
  reading: new Set(), // open conversations ("room 3")

  changed() { this.watchers.forEach((f) => f()); },
  friend(id) { return this.friends.find((f) => f.userId === id); },
  unread(kind, id) {
    return kind === "room" ? this.rooms.get(id) ?? 0 : this.direct.find((d) => d.userId === id)?.unread ?? 0;
  },
  get unreadDirect() { return this.direct.reduce((n, d) => n + d.unread, 0); },
  get unreadItems() { return this.items.filter((i) => !i.read).length; },

  async loadFriends() {
    try {
      const r = await api("GET", "/friends");
      Object.assign(this, { friends: r.friends, incoming: r.incoming, outgoing: r.outgoing, blocked: r.blocked, loaded: true, failed: "" });
    } catch (e) {
      this.failed = e.message;
    }
    this.changed();
  },
  async loadUnread() {
    try {
      const r = await api("GET", "/chat");
      this.rooms = new Map(r.rooms.map((x) => [x.id, x.unread]));
      this.direct = r.direct;
      this.changed();
    } catch (e) { console.warn("unread", e); }
  },
  async loadItems() {
    try {
      this.items = (await api("GET", "/notifications")).items;
      this.changed();
    } catch (e) { console.warn("notifications", e); }
  },
  load() { return Promise.all([this.loadFriends(), this.loadUnread(), this.loadItems()]); },
  clear() {
    Object.assign(this, { friends: [], incoming: [], outgoing: [], blocked: [], direct: [], items: [], loaded: false });
    this.rooms.clear();
  },
};

/** Several changes in a row (someone joining and leaving) load the list once. */
function soon(fn, ms = 250) {
  let timer = 0;
  return () => { clearTimeout(timer); timer = setTimeout(fn, ms); };
}
const reloadFriends = soon(() => social.loadFriends());
const reloadUnread = soon(() => social.loadUnread());

live.listen("open", () => social.load());
live.listen("friends-changed", reloadFriends);
live.listen("read", reloadUnread);
live.listen("message-changed", reloadUnread);
live.listen("presence", ({ userId, status }) => {
  const friend = social.friend(userId);
  if (!friend) return;
  friend.status = status;
  if (status === "offline") friend.room = null;
  social.changed();
});

const nameIn = (message) => (id) => id === "everyone" ? "everyone"
  : Number(id) === social.me()?.id ? social.me().displayName : social.friend(Number(id))?.name ?? message.from.name;

live.listen("message", ({ conversation: c, message: m }) => {
  if (m.from.userId === social.me()?.id) return reloadUnread();
  const key = `${c.kind} ${c.id}`;
  if (social.reading.has(key) && !document.hidden && document.hasFocus()) return;
  reloadUnread();
  if (levelOf(c.kind, c.id) !== "all") return;
  const room = c.kind === "room" && social.hooks.rooms?.().find((r) => r.id === c.id);
  notify.show({
    sound: "message",
    title: room ? `${m.from.name} in ${room.name}` : m.from.name,
    text: pref("hidePreviews", false) ? "New message" : plain(m.text, nameIn(m)).slice(0, 120) || "Sent a file",
    target: { kind: c.kind, id: c.id, name: room ? room.name : m.from.name },
  });
});

live.listen("notification", ({ item }) => {
  social.items = [item, ...social.items.filter((i) => i.id !== item.id)].slice(0, 50);
  social.changed();
  // With "every message" the message itself has shown already.
  if (item.kind === "mention" && levelOf("room", item.room.id) !== "mentions") return;
  if (item.kind === "mention" && social.reading.has(`room ${item.room.id}`) && document.hasFocus()) return;
  const target = targetOf(item);
  notify.show({ sound: "alert", title: item.from.name, text: textOf(item), target, action: item.kind === "invite" ? "Join" : "Open" });
});

const textOf = ({ kind, room }) => ({
  "friend-request": "wants to be your friend",
  "friend-accepted": "accepted your friend request",
  invite: `invites you to ${room?.name}`,
  mention: `mentioned you in ${room?.name}`,
}[kind] ?? kind);

const targetOf = ({ kind, room, from }) => ({
  "friend-request": { kind: "friends" },
  "friend-accepted": { kind: "dm", id: from.userId, name: from.name },
  invite: { kind: "join", id: room?.id, name: room?.name },
  mention: { kind: "room", id: room?.id, name: room?.name },
}[kind]);

// ---------------------------------------------------------------- pieces
/** A person's picture with their presence. The state is also in words next to it. */
export function presenceAvatar(person, status) {
  const el = avatar(person);
  return h("span", { className: "with-status" }, el, status && h("span", { className: `status-dot ${status}`, ariaHidden: "true" }));
}

const badge = (n, what) => n > 0 && h("span", { className: "count-badge" }, n > 99 ? "99+" : String(n), h("span", { className: "sr-only" }, ` ${what}`));

/** Do something with the server, then show the new lists. */
async function act(method, path, done, body) {
  try {
    await api(method, path, body);
    if (done) toast(done);
    await social.loadFriends();
    return true;
  } catch (e) {
    toast(e.message, true);
    return false;
  }
}

/** A small menu next to its button. Closes with Escape, a click elsewhere, or a choice. */
const openMenus = new WeakMap(); // button -> function that closes its menu
export function openMenu(button, items) {
  if (openMenus.has(button)) return openMenus.get(button)();
  const menu = h("div", { className: "menu", role: "menu" });
  const close = (focus = true) => {
    menu.remove();
    openMenus.delete(button);
    button.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", outside, true);
    if (focus) button.focus();
  };
  openMenus.set(button, close);
  const outside = (e) => { if (!menu.contains(e.target) && !button.contains(e.target)) close(false); };
  for (const [label, run, danger] of items.filter(Boolean)) {
    menu.append(h("button", { type: "button", role: "menuitem", className: danger ? "danger-item" : "", onclick: () => { close(); run(); } }, label));
  }
  menu.onkeydown = (e) => {
    const all = [...menu.children];
    const i = all.indexOf(document.activeElement);
    const go = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: all.length - 1 }[e.key];
    if (go !== undefined) all[(go + all.length) % all.length].focus();
    else if (e.key === "Escape" || e.key === "Tab") close();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  // Inside an open dialog, or it would be behind it.
  (button.closest("dialog") ?? document.fullscreenElement ?? document.body).append(menu);
  const r = button.getBoundingClientRect();
  const below = r.bottom + 6 + menu.offsetHeight < innerHeight;
  menu.style.left = `${Math.max(8, Math.min(r.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${below ? r.bottom + 6 : Math.max(8, r.top - menu.offsetHeight - 6)}px`;
  menu.style.transformOrigin = below ? "top right" : "bottom right";
  button.setAttribute("aria-haspopup", "menu");
  button.setAttribute("aria-expanded", "true");
  document.addEventListener("pointerdown", outside, true);
  menu.firstChild?.focus();
}

export function notifyMenu(button, { kind, id }) {
  openMenu(button, LEVELS.map(([value, label]) => [
    `${levelOf(kind, id) === value ? "✓ " : ""}${kind === "dm" && value === "mentions" ? "Only in the list" : label}`,
    () => { setLevel(kind, id, value); toast(`Notifications: ${label.toLowerCase()}`); },
  ]));
}

async function removeFriend(p) {
  const yes = await ask({ title: `Remove ${p.name}?`, text: "You stay able to read your old messages. Writing needs a friendship.", ok: "Remove", danger: true });
  if (yes) act("DELETE", `/friends/${p.userId}`, `${p.name} is no longer your friend`);
}
export async function blockPerson(p) {
  const yes = await ask({ title: `Block ${p.name}?`, text: "They can't write to you, invite you or find you by search. They are not told. In shared rooms you still hear each other; mute them there.", ok: "Block", danger: true });
  if (yes) act("PUT", `/blocks/${p.userId}`, `${p.name} is blocked`);
}

// ---------------------------------------------------------------- friends list
const ORDER = { online: 0, busy: 1, dnd: 1, idle: 2, offline: 3 };

function friendRow(f) {
  const chat = () => social.hooks.openChat({ kind: "dm", id: f.userId, name: f.name });
  const more = iconButton(`More for ${f.name}`, ICON.more, () => openMenu(more, [
    ["Show profile", () => showProfile(f.userId)],
    [f.pinned ? "Unpin" : "Pin to the top", () => act("PATCH", `/friends/${f.userId}`, "", { pinned: !f.pinned })],
    social.hooks.currentRoom?.() && ["Invite to this call", () => invite(f, social.hooks.currentRoom())],
    ["Notifications", () => notifyMenu(more, { kind: "dm", id: f.userId })],
    ["Remove friend", () => removeFriend(f), true],
    ["Block", () => blockPerson(f), true],
  ]));
  const where = f.room ? `In ${f.room.name}` : STATUS[f.status];
  const canJoin = f.room && f.room.id !== social.hooks.currentRoom?.();
  return h("li", { className: "friend" + (f.status === "offline" ? " away" : "") },
    h("button", { type: "button", className: "friend-main", onclick: chat },
      presenceAvatar(f, f.status),
      h("span", { className: "friend-text" }, h("span", { className: "friend-name" }, f.name), h("span", { className: "friend-where" }, where)),
      badge(social.unread("dm", f.userId), "unread messages")),
    canJoin && h("button", { type: "button", className: "ghost small", onclick: () => social.hooks.joinRoom(f.room.id), ariaLabel: `Join ${f.name} in ${f.room.name}` }, "Join"),
    more);
}

function requestRow(p, incoming) {
  return h("li", { className: "friend" },
    h("span", { className: "friend-main" }, avatar(p), h("span", { className: "friend-text" }, h("span", { className: "friend-name" }, p.name),
      h("span", { className: "friend-where" }, incoming ? "Wants to be your friend" : "Request sent"))),
    incoming && h("button", { type: "button", className: "primary compact", onclick: () => act("PUT", `/friends/${p.userId}`, `You and ${p.name} are friends now`) }, "Accept"),
    h("button", { type: "button", className: "ghost small", onclick: () => act("DELETE", `/friends/${p.userId}`) }, incoming ? "Decline" : "Cancel"));
}

/** The faces of the friends who are there now, over the rooms. One press opens the chat. */
export function friendStrip(box, showAll) {
  let shown = "";
  const draw = () => {
    const here = social.friends.filter((f) => f.status !== "offline")
      .sort((a, b) => b.pinned - a.pinned || !!b.room - !!a.room || ORDER[a.status] - ORDER[b.status] || a.name.localeCompare(b.name));
    const waiting = social.incoming.length;
    const now = JSON.stringify([here, waiting, social.direct.map((d) => d.unread)]);
    if (now === shown) return;
    if (box.querySelector(":active")) return setTimeout(draw, 150);
    shown = now;
    box.classList.toggle("hidden", !here.length && !waiting);
    box.replaceChildren(...[...here.slice(0, 12).map((f) => {
      const unread = social.unread("dm", f.userId);
      const where = f.room ? `In ${f.room.name}` : STATUS[f.status];
      return h("button", { type: "button", className: "strip-face", ariaLabel: `Chat with ${f.name}. ${where}${unread ? `. ${unread} unread` : ""}`, title: where,
        onclick: () => social.hooks.openChat({ kind: "dm", id: f.userId, name: f.name }) },
      presenceAvatar(f, f.status), h("span", { className: "face-name" }, f.name), unread > 0 && h("span", { className: "count-badge" }, unread > 99 ? "99+" : String(unread)));
    }),
    waiting > 0 && h("button", { type: "button", className: "ghost", onclick: showAll }, waiting === 1 ? "1 friend request" : `${waiting} friend requests`),
    here.length > 12 && h("button", { type: "button", className: "ghost", onclick: showAll }, "Show everyone")].filter(Boolean));
  };
  social.watchers.add(draw);
}

/** Draw the list into `box`, and again whenever something changes. Returns a function that stops it. */
export function friendsList(box) {
  let shown = "";
  const group = (title, rows) => rows.length ? [h("h3", {}, title), h("ul", { className: "friend-list" }, ...rows)] : [];
  const draw = () => {
    if (!box.isConnected) return;
    if (box.querySelector(":active")) return setTimeout(draw, 150); // or the click that is going on would be lost
    const { friends, incoming, outgoing } = social;
    const now = JSON.stringify([friends, incoming, outgoing, social.direct, social.loaded, social.failed, social.hooks.currentRoom?.()]);
    if (now === shown || box.querySelector('[aria-expanded="true"]')) return; // a redraw would move the open menu's button
    shown = now;
    const focused = box.contains(document.activeElement) ? [...box.querySelectorAll("button")].indexOf(document.activeElement) : -1;
    if (!social.loaded) {
      box.replaceChildren(social.failed
        ? h("div", { className: "empty-state" }, h("strong", {}, "Your friends could not be loaded"), h("span", {}, social.failed), h("button", { type: "button", className: "ghost", onclick: () => social.load() }, "Try again"))
        : h("p", { className: "muted small", role: "status" }, "Loading your friends…"));
      return;
    }
    const sorted = [...friends].sort((a, b) => b.pinned - a.pinned || ORDER[a.status] - ORDER[b.status] || a.name.localeCompare(b.name));
    const pinned = sorted.filter((f) => f.pinned);
    const here = sorted.filter((f) => !f.pinned && f.status !== "offline");
    const away = sorted.filter((f) => !f.pinned && f.status === "offline");
    // Conversations with people who are no longer friends can still be read.
    const old = social.direct.filter((d) => !social.friend(d.userId));
    box.replaceChildren(
      ...group("Requests", [...incoming.map((p) => requestRow(p, true)), ...outgoing.map((p) => requestRow(p, false))]),
      ...group("Pinned", pinned.map(friendRow)), ...group("Online", here.map(friendRow)), ...group("Offline", away.map(friendRow)),
      ...group("Earlier conversations", old.map((d) => h("li", { className: "friend away" },
        h("button", { type: "button", className: "friend-main", onclick: () => social.hooks.openChat({ kind: "dm", id: d.userId, name: d.name }) },
          avatar(d), h("span", { className: "friend-text" }, h("span", { className: "friend-name" }, d.name), h("span", { className: "friend-where" }, "Not your friend")), badge(d.unread, "unread messages"))))),
      ...(friends.length + incoming.length + outgoing.length ? [] : [h("div", { className: "empty-state" },
        h("strong", {}, "No friends yet"), h("span", {}, "Add someone by name or friend code to write to them and see when they are online."),
        h("button", { type: "button", className: "ghost", onclick: addFriendDialog }, "Add a friend"))]));
    if (focused >= 0) box.querySelectorAll("button")[focused]?.focus();
  };
  social.watchers.add(draw);
  draw();
  return () => social.watchers.delete(draw);
}

// ---------------------------------------------------------------- dialogs
/** An empty dialog with a title and a close button. */
export function sheet(title, className = "") {
  const body = h("div", { className: "sheet-body" });
  const dialog = h("dialog", { className: `sheet ${className}`, ariaLabel: title },
    h("div", { className: "sheet-head" }, h("h2", {}, title), iconButton("Close", ICON.close, () => dialog.close(), "ghost icon-only plain")), body);
  dialog.onclick = (e) => { if (e.target === dialog) dialog.close(); };
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  return { dialog, body };
}

export function addFriendDialog() {
  const { body } = sheet("Add a friend");
  const field = h("input", { type: "search", maxLength: 32, autocomplete: "off", spellcheck: false, id: "friend-search" });
  const results = h("ul", { className: "friend-list" });
  const state = h("p", { className: "muted small", role: "status" }, "Type at least two letters.");
  const code = social.me().friendCode;
  const copy = h("button", { type: "button", className: "ghost", onclick: async () => {
    try { await navigator.clipboard.writeText(code); toast("Friend code copied"); } catch { toast("Copying is not allowed here. Select the code instead", true); }
  } }, "Copy code");
  body.append(
    h("label", { className: "field-label", htmlFor: "friend-search" }, "Name or friend code"), field, state, results,
    h("div", { className: "code-row" }, h("div", {}, h("span", { className: "muted small" }, "Your friend code"), h("code", { className: "friend-code" }, code)), copy));
  let timer = 0;
  let turn = 0;
  field.oninput = () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const q = field.value.trim();
      const mine = ++turn;
      if (q.length < 2) { results.replaceChildren(); state.textContent = "Type at least two letters."; return; }
      state.textContent = "Searching…";
      try {
        const { users } = await api("GET", `/users?q=${encodeURIComponent(q)}`);
        if (mine !== turn) return; // a newer search is on its way
        state.textContent = users.length ? "" : "Nobody found. Check the spelling, or ask for their friend code.";
        results.replaceChildren(...users.map((u) => {
          const label = () => social.friend(u.userId) ? "Friends" : social.outgoing.some((p) => p.userId === u.userId) ? "Request sent" : "Add";
          const b = h("button", { type: "button", className: "ghost small", disabled: label() !== "Add", ariaLabel: `${label()}: ${u.name}` }, label());
          b.onclick = async () => {
            b.disabled = true;
            if (await act("PUT", `/friends/${u.userId}`)) b.textContent = label();
            else b.disabled = false;
          };
          return h("li", { className: "friend" }, h("span", { className: "friend-main" }, avatar(u), h("span", { className: "friend-name" }, u.name)), b);
        }));
      } catch (e) { if (mine === turn) state.textContent = e.message; }
    }, 250);
  };
  field.focus();
}

export async function showProfile(id) {
  let p;
  try { p = await api("GET", `/users/${id}`); } catch (e) { return toast(e.message, true); }
  const mine = id === social.me().id;
  const { dialog, body } = sheet("Profile", "profile-sheet");
  const face = h("span", { className: "profile-avatar", ariaHidden: "true" });
  setAvatar(face, p);
  const blocked = social.blocked.some((b) => b.userId === id);
  const requested = [...social.outgoing, ...social.incoming].some((r) => r.userId === id);
  body.append(profileCard(p, face),
    h("div", { className: "row" },
      p.friends && h("button", { type: "button", className: "primary compact", onclick: () => { dialog.close(); social.hooks.openChat({ kind: "dm", id, name: p.name }); } }, "Message"),
      !mine && !p.friends && !blocked && h("button", { type: "button", className: "primary compact", disabled: requested, onclick: async () => { if (await act("PUT", `/friends/${id}`, "Friend request sent")) dialog.close(); } }, requested ? "Request open" : "Add friend"),
      !mine && !blocked && h("button", { type: "button", className: "ghost", onclick: () => { dialog.close(); blockPerson(p); } }, "Block"),
      blocked && h("button", { type: "button", className: "ghost", onclick: async () => { if (await act("DELETE", `/blocks/${id}`, `${p.name} is no longer blocked`)) dialog.close(); } }, "Unblock")),
    !mine && h("div", {}, h("h3", {}, "Rooms you share"), p.mutualRooms.length
      ? h("ul", { className: "plain-list" }, ...p.mutualRooms.map((r) => h("li", {}, r.name)))
      : h("p", { className: "muted small" }, "None.")));
}

/** Name, words about them and their colour, as others see it. */
export function profileCard(p, face) {
  const card = h("div", { className: "profile-card" }, h("div", { className: "profile-band", ariaHidden: "true" }), face,
    h("strong", { className: "preview-name" }, p.name), p.status && h("span", { className: "muted small" }, STATUS[p.status]),
    h("p", { className: "bio" }, p.bio || ""));
  card.dataset.accent = p.accent || "";
  return card;
}

export async function invite(friend, room) {
  try {
    await api("POST", `/rooms/${room}/invites/${friend.userId}`);
    toast(`${friend.name} is invited`);
  } catch (e) { toast(e.message, true); }
}

// ---------------------------------------------------------------- notification list
const ago = (ts) => {
  const min = Math.round((Date.now() - ts) / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  if (min < 60 * 24) return `${Math.round(min / 60)} h ago`;
  return new Date(ts).toLocaleDateString([], { dateStyle: "medium" });
};

export function openNotifications() {
  const { dialog, body } = sheet("Notifications");
  const draw = () => {
    body.replaceChildren(...(social.items.length ? [
      h("ul", { className: "friend-list" }, ...social.items.map((i) => h("li", { className: "friend" + (i.read ? "" : " unread") },
        h("button", { type: "button", className: "friend-main", onclick: () => { dialog.close(); notify.open(targetOf(i)); } },
          avatar(i.from), h("span", { className: "friend-text" },
            h("span", { className: "notice-text" }, h("strong", {}, i.from.name), ` ${textOf(i)}`),
            h("span", { className: "friend-where" }, i.kind === "invite" ? `Join the call, ${ago(i.ts)}` : ago(i.ts))))))),
      h("button", { type: "button", className: "ghost", onclick: async () => {
        try { await api("DELETE", "/notifications"); social.items = []; social.changed(); draw(); } catch (e) { toast(e.message, true); }
      } }, "Clear all"),
    ] : [h("div", { className: "empty-state" }, h("strong", {}, "Nothing new"), h("span", {}, "Friend requests, invitations and mentions appear here."))]));
  };
  draw();
  if (social.unreadItems) {
    api("PUT", "/notifications/read").then(() => { social.items = social.items.map((i) => ({ ...i, read: true })); social.changed(); }, () => {});
  }
}

/** The bell in both headers, and the number of unread messages in the title of the tab. */
export function paintBells() {
  const n = social.unreadItems;
  for (const b of document.querySelectorAll(".bell")) {
    b.querySelector(".badge").textContent = n > 9 ? "9+" : n;
    b.querySelector(".badge").classList.toggle("hidden", !n);
    b.title = b.ariaLabel = n ? `Notifications, ${n} new` : "Notifications";
  }
  const total = social.unreadDirect + n;
  document.title = document.title.replace(/^\(\d+\+?\) /, "");
  if (total) document.title = `(${total > 99 ? "99+" : total}) ${document.title}`;
  $("tab-friends-count").textContent = social.unreadDirect + social.incoming.length || "";
}
social.watchers.add(paintBells);
