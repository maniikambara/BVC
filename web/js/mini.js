// A small window that stays above other apps, with who is talking and the three main buttons.
// Only Chrome and Edge can open one (Document Picture-in-Picture).
import { avatar, h, iconButton, toast } from "./api.js";
import { ICON } from "./icons.js";

export const mini = {
  win: null,
  people: () => [],
  actions: null, // app.js: { mic, deafen, leave, micOn(), deafened() }
  talking: new Set(),

  get supported() { return "documentPictureInPicture" in window; },

  async toggle() {
    if (this.win) return this.close();
    try {
      this.win = await documentPictureInPicture.requestWindow({ width: 280, height: 320 });
    } catch (e) {
      console.warn("mini window", e);
      return toast("The mini window can't be opened here", true);
    }
    const doc = this.win.document;
    doc.title = "BVC call";
    doc.documentElement.lang = "en";
    Object.assign(doc.documentElement.dataset, document.documentElement.dataset);
    for (const link of document.querySelectorAll('link[rel="stylesheet"]')) {
      doc.head.append(Object.assign(doc.createElement("link"), { rel: "stylesheet", href: link.href }));
    }
    this.win.addEventListener("pagehide", () => { this.win = null; });
    this.paint();
  },

  close() { this.win?.close(); this.win = null; },

  paint() {
    if (!this.win) return;
    const a = this.actions;
    const on = a.micOn();
    const mic = iconButton(on ? "Mute" : "Unmute", on ? ICON.mic : ICON.micOff, a.mic, `ctl${on ? "" : " off"}`);
    const deaf = iconButton(a.deafened() ? "Hear everyone again" : "Deafen", a.deafened() ? ICON.headphonesOff : ICON.headphones, a.deafen, `ctl${a.deafened() ? " off" : ""}`);
    this.win.document.body.className = "mini";
    this.win.document.body.replaceChildren(
      h("ul", { className: "friend-list" }, ...this.people().map(({ info, self }) => {
        const li = h("li", { className: "friend" }, avatar(info), h("span", { className: "friend-text" }, h("span", { className: "friend-name" }, info.username),
          h("span", { className: "friend-where" }, info.deafened ? "Deafened" : info.micOn ? "" : "Muted")));
        const key = self ? "self" : info.id;
        li.dataset.key = key;
        li.classList.toggle("speaking", this.talking.has(key));
        return li;
      })),
      h("div", { className: "mini-controls" }, mic, deaf, iconButton("Leave call", ICON.leave, a.leave, "ctl leave")));
  },

  speaking(key, on) {
    if (on) this.talking.add(key); else this.talking.delete(key);
    this.win?.document.querySelector(`[data-key="${key}"]`)?.classList.toggle("speaking", on);
  },
};
