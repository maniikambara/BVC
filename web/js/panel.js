// The side panel of a call: chat, people and activities.
import { $, avatar, h, iconButton } from "./api.js";
import { activities } from "./activities.js";
import { ChatView } from "./chat.js";
import { ICON } from "./icons.js";
import { paintSignal } from "./quality.js";
import { friendsList, invite, openMenu, presenceAvatar, showProfile, social } from "./social.js";

const TABS = [["chat", "Chat"], ["people", "People"], ["friends", "Friends"], ["activities", "Activities"]];

export const panel = {
  room: null, // { id, name }
  tab: "chat",
  chat: null,
  people: () => [], // app.js: [{ info, self, actions }]
  onchange: () => {},
  stopFriends: null,

  get isOpen() { return !$("side").classList.contains("hidden"); },

  init() {
    const tabs = $("side-tabs");
    for (const [id, label] of TABS) {
      const b = h("button", { type: "button", role: "tab", className: "tab", id: `side-tab-${id}`, onclick: () => this.open(id) }, label);
      b.setAttribute("aria-controls", "side-body");
      b.dataset.id = id;
      tabs.append(b);
    }
    tabs.onkeydown = (e) => {
      const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
      if (!step) return;
      const i = TABS.findIndex(([id]) => id === this.tab);
      this.open(TABS[(i + step + TABS.length) % TABS.length][0]);
      $(`side-tab-${this.tab}`).focus();
    };
    $("side-close").onclick = () => { this.close(); $("btn-chat").focus(); };
    social.watchers.add(() => { if (this.isOpen && this.tab === "people") this.drawPeople(); this.badge(); });
  },

  badge() {
    const n = this.room && !(this.isOpen && this.tab === "chat") ? social.unread("room", this.room.id) : 0;
    $("chat-badge").textContent = n > 99 ? "99+" : n;
    $("chat-badge").classList.toggle("hidden", !n);
    $("btn-chat").setAttribute("aria-label", n ? `Chat, ${n} unread` : "Chat");
  },

  open(tab = this.tab) {
    this.leave();
    this.tab = tab;
    $("side").classList.remove("hidden");
    $("btn-chat").classList.add("active");
    $("btn-chat").setAttribute("aria-expanded", "true");
    for (const t of $("side-tabs").children) {
      t.setAttribute("aria-selected", String(t.dataset.id === tab));
      t.tabIndex = t.dataset.id === tab ? 0 : -1;
    }
    const body = $("side-body");
    body.setAttribute("aria-labelledby", `side-tab-${tab}`);
    body.replaceChildren();
    body.className = `side-body ${tab}`;
    if (tab === "chat") {
      this.chat = new ChatView({ kind: "room", id: this.room.id, name: this.room.name });
      body.append(this.chat.el);
      this.chat.open();
      if (matchMedia("(pointer: fine)").matches) this.chat.input.focus();
    } else if (tab === "people") this.drawPeople();
    else if (tab === "friends") this.stopFriends = friendsList(body);
    else activities.mount(body);
    this.badge();
    this.onchange();
  },

  /** Show a conversation with a friend in the panel, with a way back to the friends. */
  direct(conversation) {
    this.open("friends");
    this.leave();
    this.chat = new ChatView(conversation, { onback: () => this.open("friends") });
    $("side-body").className = "side-body chat";
    $("side-body").replaceChildren(this.chat.el);
    this.chat.open();
  },

  leave() {
    this.chat?.close();
    this.stopFriends?.();
    this.chat = this.stopFriends = null;
  },

  close() {
    this.leave();
    $("side").classList.add("hidden");
    $("btn-chat").classList.remove("active");
    $("btn-chat").setAttribute("aria-expanded", "false");
    this.badge();
    this.onchange();
  },

  toggle() { if (this.isOpen) this.close(); else this.open(); },

  refreshPeople() { if (this.isOpen && this.tab === "people") this.drawPeople(); },

  drawPeople() {
    const box = $("side-body");
    if (box.querySelector('[aria-expanded="true"]')) return; // its menu is open
    if (box.querySelector(":active")) return setTimeout(() => this.refreshPeople(), 150); // a click is going on
    const focused = [...box.querySelectorAll("button")].indexOf(document.activeElement);
    const people = this.people();
    const here = new Set(people.map((p) => p.info.userId));
    const absent = social.friends.filter((f) => f.status !== "offline" && !here.has(f.userId));
    box.replaceChildren(
      h("h3", {}, `In this call (${people.length})`),
      h("ul", { className: "friend-list" }, ...people.map(({ info, self, actions }) => {
        const states = [info.reconnecting && "Reconnecting", !info.micOn && "Muted", info.deafened && "Deafened",
          info.tracks?.some((t) => t.kind === "screen") && "Sharing a screen", info.watching?.length && "Watching a screen"].filter(Boolean);
        const signal = h("span", { className: "signal-box", role: "img" });
        paintSignal(signal, info.quality ?? 0, self ? "" : info.username);
        const more = iconButton(`More for ${info.username}`, ICON.more, () => openMenu(more, actions(more)));
        return h("li", { className: "friend" }, h("button", { type: "button", className: "friend-main", onclick: () => showProfile(info.userId) }, avatar(info),
          h("span", { className: "friend-text" }, h("span", { className: "friend-name" }, info.username + (self ? " (you)" : "")), h("span", { className: "friend-where" }, states.join(", ") || "Microphone on"))),
          signal, !self && more);
      })),
      ...(absent.length ? [h("h3", {}, "Invite friends"), h("ul", { className: "friend-list" }, ...absent.map((f) => h("li", { className: "friend" },
        h("span", { className: "friend-main" }, presenceAvatar(f, f.status), h("span", { className: "friend-text" }, h("span", { className: "friend-name" }, f.name), h("span", { className: "friend-where" }, f.room ? `In ${f.room.name}` : ""))),
        h("button", { type: "button", className: "ghost small", ariaLabel: `Invite ${f.name}`, onclick: () => invite(f, this.room.id) }, "Invite"))))] : []));
    if (focused >= 0) box.querySelectorAll("button")[focused]?.focus();
  },
};
