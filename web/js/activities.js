// Things to do together in a call. The server keeps them and decides the results; this shows them.
import { ask, h, toast } from "./api.js";
import { sounds } from "./notify.js";

export const activities = {
  send: () => {}, // app.js: sends an action to the room
  me: () => null,
  box: null,
  state: { poll: null, timer: null, game: null },
  offset: 0, // the server's clock minus ours
  ticking: 0,
  wheel: null, // the last result

  /** The server's version of everything. `now` is its clock. */
  update(state, now) {
    this.state = state;
    this.offset = now - Date.now();
    this.draw();
    this.runTimer();
  },

  act(action, data = {}) { this.send({ type: "activity", action, ...data }); },

  get left() { return this.state.timer ? Math.max(0, this.state.timer.endsAt - Date.now() - this.offset) : 0; },

  runTimer() {
    clearInterval(this.ticking);
    if (!this.left) return;
    const paint = () => {
      const s = Math.ceil(this.left / 1000);
      const text = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
      for (const el of document.querySelectorAll(".timer-left")) el.textContent = text;
      if (!s) {
        clearInterval(this.ticking);
        sounds.play([[784, 0.18], [784, 0.18], [1046, 0.4]]);
        toast("The countdown has ended");
        this.draw();
      }
    };
    paint();
    this.ticking = setInterval(paint, 250);
  },

  spun({ options, index, by }) {
    this.wheel = { options, index, by };
    toast(`The wheel picked ${options[index]}`);
    this.draw(true);
  },

  mount(box) { this.box = box; this.draw(); },

  draw(spin = false) {
    if (!this.box?.isConnected) return;
    this.box.replaceChildren(this.pollSection(), this.timerSection(), this.wheelSection(spin), this.gameSection());
  },

  section: (title, ...content) => h("section", { className: "activity" }, h("h3", {}, title), ...content),
  button: (label, run, className = "ghost") => h("button", { type: "button", className, onclick: run }, label),

  pollSection() {
    const { poll } = this.state;
    if (!poll) {
      return this.section("Poll", h("p", { className: "muted small" }, "Ask the room something. Everyone has one vote and can change it."),
        this.button("Start a poll", () => listDialog("Start a poll", { question: true, ok: "Start poll" }, ({ question, options }) => this.act("poll-start", { question, options }))));
    }
    const me = this.me();
    const votes = Object.values(poll.votes);
    const mine = poll.votes[me.id];
    return this.section("Poll", h("p", { className: "poll-question" }, poll.question),
      h("div", { className: "poll", role: "group", ariaLabel: poll.question }, ...poll.options.map((option, i) => {
        const n = votes.filter((v) => v === i).length;
        const b = h("button", { type: "button", className: "poll-option", disabled: !poll.open, ariaPressed: String(mine === i), onclick: () => this.act("poll-vote", { option: i }) },
          h("span", {}, option), h("span", { className: "poll-count" }, `${n} ${n === 1 ? "vote" : "votes"}`));
        b.style.setProperty("--share", votes.length ? n / votes.length : 0);
        return b;
      })),
      h("p", { className: "muted small" }, poll.open ? `Started by ${poll.by.name}` : `Ended. ${votes.length} voted`),
      poll.open ? (poll.by.id === me.id || me.isAdmin) && this.button("End poll", () => this.act("poll-end")) : this.button("Clear", () => this.act("poll-clear")));
  },

  timerSection() {
    if (this.left) {
      return this.section("Countdown", h("p", { className: "timer-left", role: "timer" }),
        h("p", { className: "muted small" }, `Started by ${this.state.timer.by.name}`), this.button("Stop", () => this.act("timer-stop")));
    }
    const start = (minutes) => this.act("timer-start", { seconds: Math.round(minutes * 60) });
    return this.section("Countdown", h("p", { className: "muted small" }, "Everyone sees the same clock."),
      h("div", { className: "row" }, ...[1, 5, 10].map((m) => this.button(`${m} min`, () => start(m))),
        this.button("Other", async () => {
          const m = await ask({ title: "How many minutes?", ok: "Start", input: { type: "number", min: 0.5, max: 60, step: 0.5, value: 15, inputMode: "decimal" } });
          if (m) start(+m);
        })));
  },

  wheelSection(spin) {
    const w = this.wheel;
    let result = null;
    if (w) {
      result = h("ol", { className: "wheel" + (spin ? " spin" : "") }, ...w.options.map((o, i) => {
        const li = h("li", { className: i === w.index ? "picked" : "" }, o, i === w.index && h("span", { className: "small" }, " picked"));
        return li;
      }));
    }
    return this.section("Wheel", result ?? h("p", { className: "muted small" }, "Let chance decide: a map, a team, who goes first."),
      h("div", { className: "row" },
        w && this.button("Spin again", () => this.act("wheel", { options: w.options })),
        this.button(w ? "Other options" : "Spin a wheel", () => listDialog("Spin a wheel", { ok: "Spin", options: w?.options }, ({ options }) => this.act("wheel", { options })))));
  },

  gameSection() {
    const { game } = this.state;
    if (!game) {
      return this.section("Tic-tac-toe", h("p", { className: "muted small" }, "Three in a row wins. The first person to join plays against you."),
        this.button("Start a game", () => this.act("game-start")));
    }
    const me = this.me().id;
    const mark = game.x.id === me ? "X" : game.o?.id === me ? "O" : null;
    const turn = game.turn === "X" ? game.x : game.o;
    const says = game.result === "=" ? "A draw" : game.result ? `${(game.result === "X" ? game.x : game.o).name} wins`
      : !game.o ? "Waiting for a second player" : turn.id === me ? "Your turn" : `${turn.name}'s turn`;
    return this.section("Tic-tac-toe",
      h("p", { className: "small", role: "status" }, h("strong", {}, says), ` (${game.x.name} is X${game.o ? `, ${game.o.name} is O` : ""})`),
      h("div", { className: "board" }, ...game.board.map((v, cell) => h("button", {
        type: "button", disabled: !!v || !!game.result || !game.o || game.turn !== mark, ariaLabel: `Row ${Math.floor(cell / 3) + 1}, column ${(cell % 3) + 1}: ${v ?? "empty"}`,
        onclick: () => this.act("game-move", { cell }),
      }, v ?? ""))),
      h("div", { className: "row" },
        !game.o && !mark && this.button("Join", () => this.act("game-join"), "primary compact"),
        game.result && this.button("New game", () => this.act("game-start")),
        (mark || game.result || this.me().isAdmin) && this.button("Close", () => this.act("game-end"))));
  },
};

/** Ask for a list, one option per line, and a question when wanted. */
function listDialog(title, { question = false, ok, options = [] }, done) {
  const q = question && h("input", { required: true, maxLength: 80, id: "list-question" });
  const text = h("textarea", { rows: 5, required: true, value: options.join("\n"), id: "list-options" });
  const problem = h("p", { className: "error", role: "alert" });
  const dialog = h("dialog", { ariaLabel: title });
  const form = h("form", { method: "dialog", className: "join-form" }, h("h2", {}, title),
    q && h("label", { htmlFor: "list-question" }, "Question", q),
    h("label", { htmlFor: "list-options" }, "Options, one per line (2 to 10)", text), problem,
    h("div", { className: "row end" }, h("button", { type: "button", className: "ghost", onclick: () => dialog.close() }, "Cancel"), h("button", { className: "primary" }, ok)));
  form.onsubmit = (e) => {
    const list = text.value.split("\n").map((l) => l.trim().slice(0, 80)).filter(Boolean);
    if (list.length < 2 || list.length > 10) {
      e.preventDefault();
      problem.textContent = "Write 2 to 10 options, each on its own line";
      return;
    }
    done({ question: q && q.value.trim(), options: list });
  };
  dialog.append(form);
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}
