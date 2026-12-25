// One conversation: a room, or a friend. The same view is used in the lobby, beside a call and in
// its own window. The server checks and stores everything; this only shows it.
import { API_BASE, api, ask, avatar, h, hueFor, iconButton, toast } from "./api.js";
import { firstLink, formatted, plain } from "./format.js";
import { ICON } from "./icons.js";
import { live } from "./live.js";
import { pref, setPref } from "./prefs.js";
import { notifyMenu, openMenu, sheet, showProfile, social } from "./social.js";

const MAX_FILE = 8 * 1024 * 1024; // the same as the server
const MAX_TEXT = 4000;
const GROUP_WITHIN = 5 * 60_000;
/** What the server accepts (files.rs). */
const FILE_TYPES = "jpg,jpeg,png,webp,gif,pdf,txt,md,log,csv,json,toml,yaml,yml,ini,cfg,patch,diff,zip,7z,rar,docx,xlsx,pptx,odt,ods,odp,mp3,ogg,wav,flac,mp4,webm,mkv"
  .split(",").map((e) => `.${e}`).join(",");

const fileUrl = (id) => `${API_BASE}/api/files/${id}`;
const size = (n) => n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
const clock = (ts) => new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const day = (ts) => new Date(ts).toDateString();
const dayName = (ts) => day(ts) === day(Date.now()) ? "Today" : day(ts) === day(Date.now() - 86_400_000) ? "Yesterday"
  : new Date(ts).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long", year: "numeric" });

/** Photos from a phone are often larger than the limit. Make them smaller here first. */
async function shrink(file) {
  if (file.size <= MAX_FILE || !["image/jpeg", "image/png", "image/webp"].includes(file.type)) return file;
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  const k = Math.min(1, 1920 / Math.max(bitmap.width, bitmap.height));
  const canvas = h("canvas", { width: Math.round(bitmap.width * k), height: Math.round(bitmap.height * k) });
  canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.85));
  return new File([blob], file.name.replace(/\.\w+$/, "") + ".jpg", { type: "image/jpeg" });
}

const previews = new Map(); // link -> promise of its title

export class ChatView {
  /** @param {{kind: "room"|"dm", id: number, name: string}} conversation */
  constructor(conversation, { onback, popout = true } = {}) {
    Object.assign(this, conversation);
    this.key = `${this.kind} ${this.id}`;
    this.messages = new Map(); // id -> message, oldest first
    this.names = new Map(); // account id -> name
    this.people = [];
    this.seen = 0;
    this.more = false;
    this.replying = this.editing = this.file = null;
    this.mentioned = new Map(); // "@Name" typed here -> account id
    this.typers = new Map();
    this.stops = [];
    this.build(onback, popout);
  }

  get path() { return `/chat/${this.kind}/${this.id}`; }

  // -------------------------------------------------------------- the frame
  build(onback, popout) {
    const bell = iconButton("Notifications of this conversation", ICON.bell, () => notifyMenu(bell, this), "ghost icon-only plain");
    this.log = h("ol", { className: "chat-log", tabIndex: 0, ariaLabel: `Messages in ${this.name}` });
    this.status = h("div", { className: "chat-status", role: "status" });
    this.spoken = h("div", { className: "sr-only", role: "status" }); // reads new messages to screen readers
    this.typing = h("div", { className: "chat-typing small muted" });
    this.newest = h("button", { type: "button", className: "ghost small chat-newest hidden", onclick: () => this.toBottom() }, "Newest messages");
    this.input = h("textarea", { rows: 1, maxLength: MAX_TEXT, ariaLabel: `Message ${this.name}`, placeholder: `Message ${this.name}`, enterKeyHint: "send" });
    this.context = h("div", { className: "chat-context hidden" });
    this.options = h("ul", { className: "mention-list hidden", role: "listbox", ariaLabel: "People to mention", id: `mentions-${this.kind}-${this.id}` });
    this.picker = h("input", { type: "file", accept: FILE_TYPES, hidden: true });
    const attach = iconButton("Attach", ICON.attach, () => openMenu(attach, [
      ["Picture or file", () => this.picker.click()],
      ["One of your GIFs", () => this.gifs()],
    ]), "ghost icon-only plain");
    this.sendButton = h("button", { type: "submit", className: "primary icon-only", title: "Send", ariaLabel: "Send" });
    this.sendButton.innerHTML = ICON.send;
    this.form = h("form", { className: "chat-form", autocomplete: "off" }, this.context, this.options,
      h("div", { className: "chat-compose" }, attach, this.input, this.sendButton), this.picker);
    this.closed = h("p", { className: "chat-closed muted small hidden" }, "You can read this conversation. Writing needs a friendship.");
    this.el = h("section", { className: "chat-view" + (pref("compactChat", false) ? " compact" : ""), ariaLabel: `Chat with ${this.name}` },
      h("div", { className: "chat-head" },
        onback && iconButton("Back", ICON.back, onback, "ghost icon-only plain chat-back"),
        h("h2", { className: "chat-title" }, this.name),
        bell,
        popout && iconButton("Open in its own window", ICON.popout, () => {
          window.open(`/chat/${this.kind}/${this.id}`, `bvc-chat-${this.kind}-${this.id}`, "popup,width=420,height=640");
        }, "ghost icon-only plain wide-only")),
      this.status, this.spoken, this.log, this.newest, this.typing, this.closed, this.form);
    this.wire();
  }

  wire() {
    this.form.onsubmit = (e) => { e.preventDefault(); this.submit(); };
    this.input.oninput = () => { this.fit(); this.suggest(); this.tellTyping(); };
    this.input.onkeydown = (e) => this.key_(e);
    this.input.onblur = () => setTimeout(() => this.options.classList.add("hidden"), 150);
    this.picker.onchange = () => { this.attach(this.picker.files[0]); this.picker.value = ""; };
    this.input.onpaste = (e) => {
      const file = [...e.clipboardData.files][0];
      if (file) { e.preventDefault(); this.attach(file); }
    };
    let depth = 0; // entering a child fires enter and leave for the parent
    const files = (e) => [...e.dataTransfer.types].includes("Files");
    this.el.ondragenter = (e) => { if (files(e)) { e.preventDefault(); depth++; this.el.classList.add("dropping"); } };
    this.el.ondragover = (e) => { if (files(e)) e.preventDefault(); };
    this.el.ondragleave = (e) => { if (files(e) && --depth <= 0) { depth = 0; this.el.classList.remove("dropping"); } };
    this.el.ondrop = (e) => {
      if (!files(e)) return;
      e.preventDefault();
      depth = 0;
      this.el.classList.remove("dropping");
      if (e.dataTransfer.files.length > 1) toast("One file at a time. The first one is attached");
      this.attach(e.dataTransfer.files[0]);
    };
    this.log.onscroll = () => {
      this.newest.classList.toggle("hidden", this.atBottom);
      if (this.atBottom) this.markRead();
    };
  }

  get atBottom() { return this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 60; }
  toBottom() { this.log.scrollTop = this.log.scrollHeight; }

  // -------------------------------------------------------------- open and close
  open() {
    social.reading.add(this.key);
    const mine = (fn) => (m) => { if (m.conversation?.kind === this.kind && m.conversation.id === this.id) fn(m); };
    const reread = () => this.markRead();
    window.addEventListener("focus", reread);
    this.stops = [
      () => window.removeEventListener("focus", reread),
      live.listen("open", () => this.load()), // anything missed while the connection was gone
      live.listen("message", mine(({ message }) => this.arrived(message))),
      live.listen("message-changed", mine(({ message }) => { if (this.messages.has(message.id)) { this.messages.set(message.id, message); this.draw(true); } })),
      live.listen("typing", mine(({ from }) => this.someoneTypes(from))),
      live.listen("seen", mine(({ last }) => { this.seen = Math.max(this.seen, last); this.paintSeen(); })),
    ];
    const draft = pref(`draft.${this.key}`, "");
    if (draft) { this.input.value = draft; queueMicrotask(() => this.fit()); }
    return this.load();
  }

  close() {
    social.reading.delete(this.key);
    this.stops.forEach((f) => f());
    this.stops = [];
    clearInterval(this.typeTimer);
    setPref(`draft.${this.key}`, this.editing ? undefined : this.input.value.trim() || undefined);
    this.dropFile();
    this.el.remove();
  }

  async load() {
    if (!this.messages.size) this.status.replaceChildren(h("span", { className: "muted small" }, "Loading messages…"));
    try {
      if (this.kind === "room" && !this.people.length) {
        this.people = (await api("GET", `/rooms/${this.id}/members`)).members;
        this.people.forEach((p) => this.names.set(p.userId, p.name));
        if (document.activeElement === this.input) this.suggest(); // someone typed an @ already
      }
      const r = await api("GET", this.path);
      const newest = r.messages[0]?.id ?? 0;
      // After a long absence there may be a hole between old and new: start again from the new ones.
      const known = [...this.messages.values()].filter((m) => m.id < newest);
      if (known.length && r.more && !this.messages.has(newest)) this.messages.clear();
      for (const m of r.messages) this.messages.set(m.id, m);
      this.messages = new Map([...this.messages].sort(([a], [b]) => a - b));
      if (!known.length || !this.messages.has(known[0]?.id)) this.more = r.more;
      if (this.kind === "dm") {
        this.seen = r.seen;
        this.closed.classList.toggle("hidden", r.canWrite);
        this.form.classList.toggle("hidden", !r.canWrite);
      }
      this.status.replaceChildren();
      this.firstUnread ??= this.unreadStart();
      this.draw();
      this.toBottom();
      this.markRead();
    } catch (e) {
      this.status.replaceChildren(h("div", { className: "error" }, `${e.message}. `, h("button", { type: "button", className: "link", onclick: () => this.load() }, "Try again")));
    }
  }

  /** The first message that was unread when the conversation was opened. */
  unreadStart() {
    const n = social.unread(this.kind, this.id);
    const others = [...this.messages.values()].filter((m) => m.from.userId !== social.me().id && !m.deleted);
    return n ? others.at(-n)?.id ?? others[0]?.id ?? 0 : 0;
  }

  async older() {
    const first = this.messages.keys().next().value;
    const before = this.log.scrollHeight - this.log.scrollTop;
    try {
      const r = await api("GET", `${this.path}?before=${first}`);
      this.messages = new Map([...r.messages.map((m) => [m.id, m]), ...this.messages]);
      this.more = r.more;
      this.draw(true);
      this.log.scrollTop = this.log.scrollHeight - before; // stay at the same message
    } catch (e) { toast(e.message, true); }
  }

  markRead() {
    const last = [...this.messages.keys()].at(-1) ?? 0;
    if (!last || last <= (this.readTo ?? 0) || document.hidden || !document.hasFocus() || !this.atBottom) return;
    this.readTo = last;
    api("PUT", `${this.path}/read`, { last }).catch(() => { this.readTo = 0; });
  }

  // -------------------------------------------------------------- drawing
  arrived(message) {
    const stick = this.atBottom || message.from.userId === social.me().id;
    this.typers.delete(message.from.userId);
    this.paintTypers();
    const known = this.messages.has(message.id);
    this.messages.set(message.id, message);
    this.draw(true);
    if (!known && message.from.userId !== social.me().id) {
      this.spoken.textContent = `${message.from.name}: ${plain(message.text, (id) => this.nameOf(id)) || "sent a file"}`;
    }
    if (stick) { this.toBottom(); this.markRead(); } else this.newest.classList.remove("hidden");
  }

  nameOf(id) {
    if (id === "everyone") return "everyone";
    const n = Number(id);
    if (n === social.me().id) return social.me().displayName;
    return this.names.get(n) ?? social.friend(n)?.name ?? (this.kind === "dm" && n === this.id ? this.name : "someone");
  }

  draw(keepPlace = false) {
    const top = this.log.scrollTop;
    for (const m of this.messages.values()) this.names.set(m.from.userId, m.from.name);
    const items = [];
    if (this.more) items.push(h("li", { className: "chat-older" }, h("button", { type: "button", className: "ghost small", onclick: () => this.older() }, "Show older messages")));
    let last = null;
    for (const m of this.messages.values()) {
      if (!last || day(last.ts) !== day(m.ts)) { items.push(h("li", { className: "chat-day" }, dayName(m.ts))); last = null; }
      if (m.id === this.firstUnread) { items.push(h("li", { className: "chat-new" }, "New messages")); last = null; }
      const joined = last && last.from.userId === m.from.userId && m.ts - last.ts < GROUP_WITHIN && !m.replyTo;
      items.push(this.item(m, joined));
      last = m;
    }
    if (!this.messages.size) {
      items.push(h("li", { className: "empty-state" }, h("strong", {}, "No messages yet"),
        h("span", {}, this.kind === "room" ? "Everyone who can join this room can read what you write here." : `Only you and ${this.name} can read this.`)));
    }
    // Pictures already on screen are kept, so a new message doesn't make them flicker.
    const kept = new Map([...this.log.querySelectorAll("img[data-file]")].map((i) => [i.dataset.file, i]));
    this.log.replaceChildren(...items);
    for (const img of this.log.querySelectorAll("img[data-file]")) {
      const old = kept.get(img.dataset.file);
      if (old) { old.onclick = null; img.replaceWith(old); }
    }
    this.paintSeen();
    if (keepPlace) this.log.scrollTop = top;
  }

  item(m, joined) {
    const mine = m.from.userId === social.me().id;
    const li = h("li", { className: "chat-msg" + (joined ? " joined" : "") + (mine ? " mine" : "") });
    li.dataset.id = m.id;
    const content = h("div", { className: "chat-content" });
    if (!joined) {
      const who = h("button", { type: "button", className: "who-name", onclick: () => showProfile(m.from.userId) }, m.from.name);
      who.style.setProperty("--hue", hueFor(m.from.name));
      content.append(h("div", { className: "who" }, who, h("time", { dateTime: new Date(m.ts).toISOString() }, clock(m.ts))));
    }
    if (m.replyTo) {
      content.append(h("button", { type: "button", className: "reply-to", onclick: () => this.jump(m.replyTo.id) },
        h("strong", {}, m.replyTo.name ?? "Someone"), ` ${plain(m.replyTo.text || "", (id) => this.nameOf(id)) || "a message"}`));
    }
    if (m.deleted) {
      content.append(h("p", { className: "text muted deleted" }, "This message was deleted"));
      li.append(joined ? h("span", { className: "gutter" }) : avatar(m.from), content);
      return li;
    }
    if (m.text) {
      const body = h("div", { className: "text" });
      body.append(formatted(m.text, (id) => {
        const me = id === "everyone" || Number(id) === social.me().id;
        return h("span", { className: "mention" + (me ? " me" : "") }, `@${this.nameOf(id)}`);
      }));
      if (m.edited) body.append(h("span", { className: "edited muted" }, " (edited)"));
      content.append(body);
      this.preview(m, content);
    }
    if (m.file) content.append(this.attachment(m.file));
    li.append(joined ? h("span", { className: "gutter" }, h("time", { ariaHidden: "true" }, clock(m.ts))) : avatar(m.from), content, this.tools(m, mine));
    return li;
  }

  tools(m, mine) {
    const canDelete = mine || (this.kind === "room" && social.me().isAdmin);
    const writable = !this.form.classList.contains("hidden");
    const b = (label, icon, run) => iconButton(`${label} message from ${m.from.name}`, icon, run, "ghost icon-only plain");
    const more = b("Actions for the", ICON.more, () => openMenu(more, [
      writable && ["Reply", () => this.reply(m)],
      mine && writable && m.text && ["Edit", () => this.edit(m)],
      m.text && ["Copy text", () => navigator.clipboard.writeText(plain(m.text, (id) => this.nameOf(id))).then(() => toast("Copied"), () => toast("Copying is not allowed here", true))],
      canDelete && ["Delete", () => this.remove(m), true],
    ]));
    return h("div", { className: "msg-tools" }, writable && b("Reply to", ICON.reply, () => this.reply(m)), more);
  }

  attachment(file) {
    const url = fileUrl(file.id);
    if (file.kind === "file") {
      const icon = h("span", { ariaHidden: "true" });
      icon.innerHTML = ICON.file;
      return h("a", { className: "chat-file", href: url, download: file.name }, icon,
        h("span", {}, h("strong", {}, file.name), h("span", { className: "muted small" }, `${size(file.size)}, download`)));
    }
    const img = h("img", { src: url, alt: file.name, width: file.width, height: file.height, loading: "lazy", decoding: "async" });
    img.dataset.file = file.id;
    img.onerror = () => { img.alt = `${file.name} could not be loaded`; };
    return h("button", { type: "button", className: "chat-picture", ariaLabel: `Open ${file.name}`, onclick: () => {
      const { dialog, body } = sheet(file.name, "picture-sheet");
      body.append(h("img", { src: url, alt: file.name, width: file.width, height: file.height }),
        h("a", { className: "button-link", href: url, download: file.name }, `Download (${size(file.size)})`));
      dialog.querySelector("h2").classList.add("clip");
    } }, img);
  }

  /** The title of a linked page. The server fetches it, so the website doesn't see who reads this. */
  async preview(m, content) {
    const url = pref("linkPreviews", true) && firstLink(m.text);
    if (!url) return;
    if (!previews.has(url)) previews.set(url, api("GET", `/preview?url=${encodeURIComponent(url)}`).catch(() => ({})));
    const p = await previews.get(url);
    if (!p.title || !content.isConnected) return;
    const stick = this.atBottom;
    content.append(h("a", { className: "link-card", href: url, target: "_blank", rel: "noopener noreferrer nofollow" },
      h("span", { className: "muted small" }, p.site), h("strong", {}, p.title), p.description && h("span", { className: "small" }, p.description)));
    if (stick) this.toBottom();
  }

  paintSeen() {
    this.log.querySelector(".seen")?.remove();
    if (this.kind !== "dm") return;
    const mine = [...this.messages.values()].filter((m) => m.from.userId === social.me().id && m.id <= this.seen).at(-1);
    if (mine && mine.id === [...this.messages.keys()].at(-1)) {
      this.log.querySelector(`[data-id="${mine.id}"] .chat-content`)?.append(h("span", { className: "seen muted small" }, "Seen"));
    }
  }

  jump(id) {
    const el = this.log.querySelector(`[data-id="${id}"]`);
    if (!el) return toast("That message is further back. Load older messages first");
    el.scrollIntoView({ block: "center" });
    el.classList.add("found");
    setTimeout(() => el.classList.remove("found"), 1500);
  }

  // -------------------------------------------------------------- typing
  tellTyping() {
    if (!this.input.value.trim() || Date.now() - (this.told ?? 0) < 3000 || !pref("sendTyping", true)) return;
    this.told = Date.now();
    live.send({ type: "typing", kind: this.kind, id: this.id });
  }

  someoneTypes(from) {
    if (from.userId === social.me().id) return;
    this.typers.set(from.userId, { name: from.name, until: Date.now() + 5000 });
    this.paintTypers();
    clearInterval(this.typeTimer);
    this.typeTimer = setInterval(() => this.paintTypers(), 1000);
  }

  paintTypers() {
    for (const [id, t] of this.typers) if (t.until < Date.now()) this.typers.delete(id);
    if (!this.typers.size) clearInterval(this.typeTimer);
    const names = [...this.typers.values()].map((t) => t.name);
    this.typing.textContent = !names.length ? "" : names.length === 1 ? `${names[0]} is typing…`
      : names.length === 2 ? `${names[0]} and ${names[1]} are typing…` : "Several people are typing…";
  }

  // -------------------------------------------------------------- writing
  fit() {
    this.input.style.height = "auto";
    this.input.style.height = `${Math.min(this.input.scrollHeight + 2, 160)}px`;
  }

  key_(e) {
    if (e.isComposing || e.keyCode === 229) return; // still choosing a character
    const options = [...this.options.children];
    if (!this.options.classList.contains("hidden") && options.length) {
      const at = options.findIndex((o) => o.ariaSelected === "true");
      const go = { ArrowDown: at + 1, ArrowUp: at - 1 }[e.key];
      if (go !== undefined) { this.pick_((go + options.length) % options.length); return e.preventDefault(); }
      if (e.key === "Enter" || e.key === "Tab") { options[Math.max(0, at)].onmousedown(e); return e.preventDefault(); }
      if (e.key === "Escape") { this.options.classList.add("hidden"); e.stopPropagation(); return e.preventDefault(); }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (!e.repeat) this.submit();
    } else if (e.key === "Escape" && (this.replying || this.editing || this.file)) {
      e.stopPropagation();
      this.reset();
    } else if (e.key === "ArrowUp" && !this.input.value) {
      const mine = [...this.messages.values()].filter((m) => m.from.userId === social.me().id && !m.deleted && m.text).at(-1);
      if (mine) { e.preventDefault(); this.edit(mine); }
    }
  }

  pick_(i) {
    [...this.options.children].forEach((o, n) => { o.ariaSelected = String(n === i); });
    this.input.setAttribute("aria-activedescendant", this.options.children[i]?.id ?? "");
  }

  /** Names after an @, for rooms. */
  suggest() {
    const before = this.input.value.slice(0, this.input.selectionStart);
    const m = this.kind === "room" && /(?:^|\s)@([^\s@]{0,20})$/.exec(before);
    const hide = !m;
    if (m) {
      const q = m[1].toLowerCase();
      const found = this.people.filter((p) => p.userId !== social.me().id && p.name.toLowerCase().includes(q)).slice(0, 6);
      if (social.me().isAdmin && "everyone".startsWith(q)) found.push({ userId: "everyone", name: "everyone" });
      this.options.replaceChildren(...found.map((p, i) => {
        const o = h("li", { role: "option", id: `${this.options.id}-${i}`, ariaSelected: String(i === 0) }, p.userId === "everyone" ? h("span", { className: "mini-avatar plain" }, "@") : avatar(p), p.name);
        o.onmousedown = (e) => {
          e.preventDefault();
          const start = before.length - m[1].length - 1;
          this.input.setRangeText(`@${p.name} `, start, before.length, "end");
          this.mentioned.set(`@${p.name}`, p.userId);
          this.options.classList.add("hidden");
          this.input.focus();
        };
        return o;
      }));
      this.options.classList.toggle("hidden", !found.length);
    } else this.options.classList.toggle("hidden", hide);
  }

  /** What was typed, with the mentions as account ids. Longer names first, so "Ana" doesn't match in "Ana Maria". */
  encode(text) {
    const names = [...this.mentioned].sort((a, b) => b[0].length - a[0].length);
    for (const [name, id] of names) text = text.replaceAll(name, `<@${id}>`);
    return text;
  }

  decode(text) {
    return text.replace(/<@(\d+|everyone)>/g, (_, id) => {
      const name = `@${this.nameOf(id)}`;
      this.mentioned.set(name, id);
      return name;
    });
  }

  showContext(title, detail) {
    this.context.replaceChildren(h("div", {}, h("strong", {}, title), detail),
      iconButton("Cancel", ICON.close, () => this.reset(), "ghost icon-only plain"));
    this.context.classList.remove("hidden");
  }

  reply(m) {
    this.reset();
    this.replying = m.id;
    this.showContext(`Replying to ${m.from.name}`, h("span", { className: "muted small clip" }, plain(m.text, (id) => this.nameOf(id)) || m.file?.name));
    this.input.focus();
  }

  edit(m) {
    this.reset();
    this.editing = m.id;
    this.input.value = this.decode(m.text);
    this.showContext("Editing your message", h("span", { className: "muted small" }, "Esc cancels"));
    this.fit();
    this.input.focus();
  }

  reset() {
    if (this.editing) this.input.value = "";
    this.replying = this.editing = null;
    this.dropFile();
    this.context.classList.add("hidden");
    this.fit();
  }

  async remove(m) {
    const mine = m.from.userId === social.me().id;
    const yes = await ask({ title: "Delete this message?", text: mine ? "It is removed for everyone, with its file." : `It was written by ${m.from.name}. It is removed for everyone, with its file.`, ok: "Delete", danger: true });
    if (!yes) return;
    try { await api("DELETE", `/messages/${m.id}`); } catch (e) { toast(e.message, true); }
  }

  dropFile() {
    if (this.fileUrl) URL.revokeObjectURL(this.fileUrl);
    this.file = this.fileUrl = null;
  }

  async attach(file) {
    if (!file) return;
    if (this.editing) return toast("Finish editing first", true);
    try { file = await shrink(file); } catch { return toast("That picture can't be read", true); }
    if (file.size > MAX_FILE) return toast("That file is too large. The limit is 8 MB", true);
    if (!file.size) return toast("That file is empty", true);
    const replying = this.replying;
    this.reset();
    this.replying = replying;
    this.file = file;
    const picture = file.type.startsWith("image/") && file.type !== "image/svg+xml";
    this.fileUrl = picture ? URL.createObjectURL(file) : null;
    this.showContext(picture ? "Picture" : "File", h("span", { className: "attach-preview" },
      picture && h("img", { src: this.fileUrl, alt: "", width: 48, height: 48 }), h("span", { className: "muted small clip" }, `${file.name}, ${size(file.size)}`)));
    this.input.focus();
  }

  async gifs() {
    const { dialog, body } = sheet("Your GIFs");
    body.append(h("p", { className: "muted small", role: "status" }, "Loading…"));
    try {
      const { gifs } = await api("GET", "/me/gifs");
      const add = h("button", { type: "button", className: "ghost", onclick: () => { dialog.close(); this.picker.click(); } }, "Send a new GIF");
      body.replaceChildren(gifs.length ? h("div", { className: "gif-grid" }, ...gifs.map((g) => h("button", { type: "button", ariaLabel: `Send ${g.name}`, onclick: async () => {
        dialog.close();
        try {
          const { id } = await api("POST", `${this.path}/gifs`, { fileId: g.id });
          this.arrived(await api("POST", this.path, { fileId: id }));
        } catch (e) { toast(e.message, true); }
      } }, h("img", { src: fileUrl(g.id), alt: g.name, width: g.width, height: g.height, loading: "lazy" }))))
        : h("div", { className: "empty-state" }, h("strong", {}, "No GIFs yet"), h("span", {}, "GIFs you send are kept here, so you can send them again.")), add);
    } catch (e) { body.replaceChildren(h("p", { className: "error" }, e.message)); }
  }

  async submit() {
    if (this.sending) return;
    const typed = this.input.value.trim();
    if (!typed && !this.file) return;
    const text = this.encode(typed);
    this.sending = true;
    this.sendButton.disabled = true;
    try {
      if (this.editing) {
        const changed = await api("PATCH", `/messages/${this.editing}`, { text });
        this.messages.set(changed.id, changed);
        this.draw(true);
      } else {
        let fileId = null;
        if (this.file) {
          this.context.querySelector("strong").textContent = "Uploading…";
          const file = this.file;
          // The type is decided by the server from the content, so a plain blob is enough.
          ({ id: fileId } = await api("PUT", `${this.path}/files?name=${encodeURIComponent(file.name || "picture.png")}`,
            new Blob([file], { type: "application/octet-stream" }), 60000));
        }
        this.arrived(await api("POST", this.path, { text, replyTo: this.replying, fileId }));
      }
      this.firstUnread = 0;
      this.input.value = "";
      this.mentioned.clear();
      this.reset();
    } catch (e) {
      toast(e.message, true); // what was typed stays
      if (this.file) this.context.querySelector("strong").textContent = "Not sent";
    } finally {
      this.sending = false;
      this.sendButton.disabled = false;
      if (matchMedia("(pointer: fine)").matches) this.input.focus();
    }
  }
}
