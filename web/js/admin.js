// Admin panel: approve accounts, manage them, create rooms and choose who can join them.
// The server checks admin rights on every request; hiding the panel is only for looks.

import { $, api, ask, avatar, h, toast } from "./api.js";

let data = { users: [], rooms: [] };
let myId = null;

export async function openAdmin(me) {
  myId = me.id;
  await refresh();
}

async function refresh() {
  data = await api("GET", "/admin/overview");
  render();
  api("GET", "/admin/health").then(renderHealth, (e) => {
    $("admin-health").replaceChildren(h("p", { className: "error" }, `The state of the server could not be loaded: ${e.message}`));
  });
}

/** How the server and its media servers are doing. */
function renderHealth(x) {
  const { own, cloudflare, turn } = x.sfu;
  const inCalls = x.calls.reduce((n, c) => n + c.people, 0);
  const attempts = (s) => `${s.created} connections since the server started${s.failed ? `, ${s.failed} failed` : ""}`;
  const facts = [
    ["Online now", `${x.online} ${x.online === 1 ? "person" : "people"}`],
    ["In calls", inCalls ? `${inCalls} in ${x.calls.length} ${x.calls.length === 1 ? "room" : "rooms"}` : "Nobody"],
    ["Your own SFU", !own ? "Not set up" : !own.live.reachable ? "Does not answer. New calls use Cloudflare if it is set up"
      : `${own.live.sessions == null ? "Answers" : `Answers, ${own.live.sessions} media connections open`}. ${attempts(own)}`, own && !own.live.reachable],
    ["Cloudflare SFU", cloudflare ? `Set up. ${attempts(cloudflare)}` : "Not set up, so there is no fallback"],
    ["Relay (TURN)", turn ? "Set up" : "Not set up. People behind strict networks may not connect"],
    ["Messages in 7 days", String(x.messagesThisWeek)],
    ["Files in the chat", `${(x.fileBytes / 1024 / 1024).toFixed(1)} MB`],
  ];
  $("admin-health").replaceChildren(...facts.map(([k, v, bad]) => h("div", {}, h("dt", {}, k), h("dd", { className: bad ? "error-text" : "" }, v))));
}

/** Send a change, then show the new state. Errors are shown as a toast. */
async function change(method, path, body) {
  try {
    await api(method, path, body);
    return true;
  } catch (e) {
    toast(e.message, true);
    return false;
  } finally {
    await refresh().catch((e) => toast(e.message, true));
  }
}

const button = (text, onclick, className = "ghost") => h("button", { type: "button", className, onclick }, text);
const date = (ms) => (ms ? new Date(ms).toLocaleDateString([], { dateStyle: "medium" }) : "never");
/** Name and email, for lists where two people may share a name. */
const label = (u) => `${u.displayName} (${u.email ?? u.username ?? "no email"})`;

function render() {
  const waiting = data.users.filter((u) => !u.approved);
  const accounts = data.users.filter((u) => u.approved);
  $("admin-waiting").replaceChildren(
    ...(waiting.length ? waiting.map(waitingRow) : [h("p", { className: "muted" }, "Nobody is waiting.")]));
  $("admin-rooms").replaceChildren(
    ...(data.rooms.length ? data.rooms.map(roomBox) : [h("p", { className: "muted" }, "No rooms yet. Add the first one above.")]));
  $("admin-users").replaceChildren(...accounts.map(accountRow));
  $("count-waiting").textContent = waiting.length;
  $("count-rooms").textContent = data.rooms.length;
  $("count-users").textContent = accounts.length;
}

function person(u, details) {
  return h("div", { className: "person" },
    avatar({ name: u.displayName, userId: u.id, avatar: u.avatar }),
    h("div", {},
      h("div", {}, h("strong", {}, u.displayName),
        u.isAdmin && h("span", { className: "tag" }, "Admin"),
        u.disabled && h("span", { className: "tag off" }, "Disabled"),
        u.id === myId && h("span", { className: "muted" }, " (you)")),
      h("div", { className: "muted" }, u.email ?? `No email yet (old username: ${u.username})`),
      h("div", { className: "muted small" }, details)));
}

function waitingRow(u) {
  return h("div", { className: "admin-row" },
    person(u, `Registered ${date(u.createdAt)}`),
    h("div", { className: "row" },
      button("Approve", () => change("PATCH", `/admin/users/${u.id}`, { approve: true }), "primary compact"),
      button("Reject", async () => {
        const yes = await ask({
          title: `Reject ${u.displayName}?`,
          text: "This deletes the account. They can register again.",
          ok: "Reject", danger: true,
        });
        if (yes) change("DELETE", `/admin/users/${u.id}`);
      })));
}

function accountRow(u) {
  const path = `/admin/users/${u.id}`;
  const mine = u.id === myId;
  return h("div", { className: "admin-row" },
    person(u, `Last login: ${date(u.lastLoginAt)}`),
    h("div", { className: "row" },
      button(u.email ? "Change email" : "Set email", async () => {
        const email = await ask({
          title: `Email for ${u.displayName}`,
          text: "They log in with this address, and password reset links go to it.",
          ok: "Save",
          input: { type: "email", maxLength: 254, value: u.email ?? "" },
        });
        if (email) change("PATCH", path, { email });
      }),
      !mine && button(u.isAdmin ? "Remove admin" : "Make admin", async () => {
        const yes = u.isAdmin || await ask({
          title: `Make ${u.displayName} an admin?`,
          text: "Admins can manage all accounts and rooms, and can join every room.",
          ok: "Make admin",
        });
        if (yes) change("PATCH", path, { isAdmin: !u.isAdmin });
      }),
      !mine && button(u.disabled ? "Enable" : "Disable", () => change("PATCH", path, { disabled: !u.disabled })),
      !mine && button("Delete", async () => {
        const yes = await ask({
          title: `Delete ${u.displayName}?`,
          text: "This can't be undone. To only block them, use Disable.",
          ok: "Delete", danger: true,
        });
        if (yes) change("DELETE", path);
      })));
}

function roomBox(room) {
  const path = `/admin/rooms/${room.id}`;
  const members = data.users.filter((u) => room.memberIds.includes(u.id));
  // Admins can join every room already.
  const others = data.users.filter((u) => u.approved && !u.isAdmin && !room.memberIds.includes(u.id));

  const add = h("select", {
    ariaLabel: `Add someone to ${room.name}`,
    disabled: !others.length,
    onchange: () => change("PUT", `${path}/members/${add.value}`),
  }, h("option", { value: "" }, others.length ? "Add someone…" : "Everyone is added"),
    ...others.map((u) => h("option", { value: u.id }, label(u))));

  return h("div", { className: "admin-room" },
    h("div", { className: "row between" },
      h("strong", {}, room.name),
      h("div", { className: "row" },
        button("Rename", async () => {
          const name = await ask({
            title: "Rename room", ok: "Save", input: { maxLength: 64, value: room.name },
          });
          if (name) change("PATCH", path, { name });
        }),
        button("Delete", async () => {
          const yes = await ask({
            title: `Delete ${room.name}?`,
            text: "Anyone in the room is disconnected, and its chat and files are deleted. This can't be undone.",
            ok: "Delete", danger: true,
          });
          if (yes) change("DELETE", path);
        }))),
    h("div", { className: "chips" },
      ...members.map((u) => h("span", { className: "chip", title: label(u) }, u.displayName,
        h("button", {
          type: "button", ariaLabel: `Remove ${u.displayName} from ${room.name}`, title: "Remove from room",
          onclick: () => change("DELETE", `${path}/members/${u.id}`),
        }, "\u00d7"))),
      !members.length && h("span", { className: "muted small" }, "Only admins can see this room.")),
    add,
    h("label", { className: "check" }, h("input", { type: "checkbox", checked: room.adminScreens, onchange: (e) => change("PATCH", path, { adminScreens: e.target.checked }) }),
      "Only admins can share a screen"));
}

$("room-form").onsubmit = async (e) => {
  e.preventDefault();
  const name = $("new-room").value.trim();
  if (name && await change("POST", "/admin/rooms", { name })) $("new-room").value = "";
};
$("admin-refresh").onclick = () => refresh().catch((e) => toast(e.message, true));
