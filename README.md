# BVC (Bnetot Video/Voice Call) — voice & video calls over your own SFU or Cloudflare's

A Meet-style call app: a **Rust (axum) backend** plus a **web client** (plain JS, no build step).
Media (audio, video, screen share) flows between each browser and an **SFU** directly. The
Rust server only holds the secret SFU tokens and tells everyone in a room who is there.

```
 Browser ──HTTP /api/sessions/*──▶ Rust server ──Bearer token──▶ own SFU (BSFU) API
    │                                    └── fallback ─────────▶ Cloudflare SFU API
    │      ◀──WebSocket /api/rooms/{room}/ws (presence, tracks, chat)
    └══════════ WebRTC media (UDP) ══════════▶ the SFU the room is on
```

### Which SFU is used

- **Own SFU first.** New sessions go to `SFU_BASE_URL` (BSFU). If it can't create one
  (down, unreachable, or wrong token), BVC uses Cloudflare (`CF_APP_ID` / `CF_APP_TOKEN`)
  and skips your SFU for 30 s before trying it again.
- **One SFU per room.** The first session in a room decides the SFU. Everyone who joins
  later goes to the same one, because tracks can't be pulled between two different SFUs.
  When the room empties, the choice is cleared.
- Either SFU can be left out. Own only means no fallback. Cloudflare only works like the
  original BVC.
- If your SFU dies in the middle of a call, everyone's client notices the lost media and
  rejoins by itself, which moves the room to Cloudflare.

## Features (web v1)

- Accounts: register with an email and password; an admin approves the account before it can log in
- Password reset by email, over any SMTP provider
- Rooms: admins create them and add people. Everyone sees only the rooms they were added to, as
  boxes to click, with who is in the call right now
- Admin panel: approve or reject accounts, make admins, disable or delete accounts, change emails,
  create, rename and delete rooms, add and remove people
- Rejoins by itself after a network problem, without showing the person twice
- Camera/mic preview before joining, mute (`M`) and camera (`V`) toggles
- Switch microphone or camera during a call (arrow beside each button); the choice is remembered
- Screen sharing (with tab/system audio where the browser allows it), shown in a spotlight area
  - Modes: game/video (1080p 60 fps, up to 8 Mbps), lighter (720p 60 fps, 4 Mbps), text (1440p 30 fps, 5 Mbps).
    Sent as H.264 so the graphics card can encode it. The SFU sends that bitrate to **each** viewer.
- Speaking indicator, text chat with unread badge, join/leave notices
- Responsive interface: works on phones (portrait and landscape), tablets and desktops, with large
  touch targets, notch/safe-area support, keyboard focus outlines, and reduced-motion support

## Setup

1. Install Rust (stable) — https://rustup.rs
2. Own SFU: run [BSFU](../BSFU) and put its address and the same `SFU_APP_ID` /
   `SFU_APP_TOKEN` in `SFU_BASE_URL`, `SFU_APP_ID`, `SFU_APP_TOKEN`.
3. Optional Cloudflare fallback: in the Cloudflare dashboard go to
   **Realtime → Serverless SFU → Create application** and copy the **App ID** and
   **App Secret (token)** into `CF_APP_ID` / `CF_APP_TOKEN`.
4. Optional but recommended: **Realtime → TURN Server → Create**, copy the key ID and API
   token into `CF_TURN_KEY_ID` / `CF_TURN_KEY_TOKEN`. TURN relays media for people behind
   strict firewalls, whichever SFU the room uses.
5. Database: create an empty MySQL 8+ / MariaDB 10.5+ database and run the files in
   [`server/migrations/`](server/migrations) in it, in order, each one once. Put the connection
   in `DB_HOST`, `DB_PORT`, `DB_USERNAME`, `DB_PASSWORD`, `DB_DATABASE`, and the path of the
   CA certificate in `CA_CERT` if your provider gives you one.
6. Optional: put your email provider's SMTP settings in `SMTP_*`, and the address people open
   BVC at in `PUBLIC_URL`. Without this, password reset is off.
7. Create your `.env` (each section of `.env.example` says what it is for):

   ```shell
   cp .env.example .env
   ```

8. Run it from the project root:

   ```shell
   cargo run -p bvc-web
   ```

9. Open http://localhost:8080 and create your account, then make it the first admin (from the
   folder with your `.env`):

   ```shell
   cargo run -p bvc-web -- make-admin you@example.com   # or: ./bvc-web make-admin you@example.com
   ```

10. Log in, open **Admin panel**, add a room, and go back to join it. To test with a second person,
    use another browser or a private window with a second account: an account can be in a room once.

> Browsers only allow camera/mic on `https://` or `http://localhost`. To test from another
> device on your network, put the server behind HTTPS (e.g. `cloudflared tunnel --url http://localhost:8080`).

## Project layout

```
Cargo.toml            workspace (the server only; desktop/ is its own workspace)
server/src/
  main.rs             router, static file serving, CORS
  config.rs           env config (database, own SFU, Cloudflare fallback, TURN)
  db.rs               database connection pool (TLS with CA_CERT)
  auth.rs             accounts, login sessions, login throttling, password resets
  mail.rs             SMTP
  admin.rs            admin panel API
  rooms.rs            room list and who may join
  sfu.rs              SFU HTTP client: own-first/Cloudflare-fallback, Cloudflare TURN
  api.rs              /api/config and /api/sessions/* proxy routes (per-session SFU routing)
  ws.rs               /api/rooms/{id}/ws presence, lost connections, track announcements, chat
  state.rs            who is in which room right now (with its SFU), SFU sessions
web/
  index.html, css/style.css
  js/sfu.js           WebRTC + SFU client (push / pull / close tracks)
  js/app.js           login, lobby & call UI, reconnecting
  js/admin.js         admin panel
  js/api.js           backend requests and small UI helpers
server/migrations/    SQL to run in your database
desktop/              Windows app (Tauri 2): a native window around the web client
mobile/               Android app (Capacitor 6): the web client in an Android WebView
deploy/               docker compose stack for a free cloud VM (BVC + SFU + database + HTTPS)
Dockerfile            BVC server image
.github/workflows/    builds the Windows installer and the Android APK on GitHub
```

## Desktop (Windows) and Android apps

Both apps are thin shells: they open **your BVC server** in a native window, so the page, login
cookie and WebSocket share one origin, exactly as in a browser tab. The apps do not bundle the web
client, so a server update reaches everyone without a new install. The server must use `https://`
(the camera and microphone are blocked on plain http, except on `localhost`).

**Easiest: build on GitHub (no Android SDK or Windows machine needed).**

1. Push this project to GitHub. In **Settings > Secrets and variables > Actions > Variables**, add
   `BVC_SERVER_URL` = `https://call.example.com` (your server).
2. **Actions > Build apps > Run workflow.** When it finishes, download `bvc-windows` (the `.exe`
   installer) and `bvc-android` (`app-debug.apk`) from the run's **Artifacts**.

**Build locally.**

```shell
# Windows app: needs Rust and the Tauri CLI (cargo install tauri-cli --version "^2" --locked)
cd desktop
BVC_SERVER_URL=https://call.example.com cargo tauri build        # PowerShell: $env:BVC_SERVER_URL="..."
# installer: desktop/target/release/bundle/nsis/

# Android app: needs Node 20, JDK 17 and the Android SDK
cd mobile
npm install
BVC_SERVER_URL=https://call.example.com npm run android:add
cd android && ./gradlew assembleDebug
# APK: mobile/android/app/build/outputs/apk/debug/app-debug.apk
```

- Windows without `BVC_SERVER_URL`: the app shows a page that asks for the address once and remembers
  it (open the app, then add `?change` to that page's address to pick another server). For testing,
  `BVC_SERVER_URL` can also be set when you start the exe.
- Android asks for the camera and microphone the first time you join a call.
- **Screen sharing is not available in the Android app** (Android WebView has no screen capture API).
  The button is hidden there. Watching someone else's shared screen works.
- The APK is a debug build, which installs directly (allow "install unknown apps"). For the Play Store
  or a release build you need your own signing key and a launcher icon; this skeleton uses Capacitor's
  default icon and the Windows icon comes from `desktop/icon.svg` (`cargo tauri icon icon.svg`).
- The Windows installer is not code-signed, so SmartScreen shows a warning on first run.
- Not tested on real devices yet. `cargo check` of the desktop shell passes on Linux, and the Android
  project generates with the permissions patch applied. Nothing was built into an exe or apk.

## Cloud stack (free VM)

`deploy/` runs everything on one VM with Docker: BVC, **SFU** (the cloud edition of BSFU, in the
folder `../SFU`), MariaDB (migrations applied on first start) and Caddy (automatic HTTPS). Put the
`BVC` and `SFU` folders side by side on the VM, then:

```shell
cd BVC
cp deploy/.env.cloud.example deploy/.env      # fill in DOMAIN and the passwords
docker compose -f deploy/docker-compose.yml up -d --build
```

Open `https://your-domain` and register. Then make that account the first admin:

```shell
docker compose -f deploy/docker-compose.yml exec bvc bvc-web make-admin you@example.com
```

 The SFU README explains which free clouds can carry the media (it needs UDP:
Oracle Cloud Always Free works) and which firewall ports to open (TCP 80 and 443, UDP 40000 to 40003).

## Accounts

- Passwords are stored as Argon2id hashes. A login lasts 30 days in an HttpOnly cookie, and the
  database only holds a SHA-256 of its token.
- After 10 failed logins for one email, or 30 from one address, within 15 minutes, more
  attempts get `429`. Behind a proxy or tunnel set `TRUST_PROXY=true`, otherwise all visitors
  count as one address.
- New accounts can't log in until an admin approves them. The first admin is made with
  `bvc-web make-admin EMAIL`. The email address itself isn't verified, so approve people you know.
- A reset link works once, for one hour, and an account can ask for 3 per hour. Using it logs out
  every device. The reset page answers the same for emails without an account.
- Disabling or deleting an account, or removing someone from a room, also ends their call.
- Admins can join every room. They can't disable, delete or demote themselves, so one is always left.

**Updating from the username version:** run `002_email_rooms_admin.sql`. Old accounts stay approved
but have no email yet, so they can't log in. Set yours in the database, then run `make-admin`:
`UPDATE users SET email = 'you@example.com' WHERE username = 'yourname';`
You can set the others in the admin panel.

## Lost connections

- The server pings every 5 s and treats 15 s of silence as a lost connection. The person is shown as
  "Reconnecting…" for another 15 s and then removed.
- The client reconnects by itself, also when only the audio/video connection died, and continues a
  running screen share. The new connection takes the old one's place, so nobody is shown twice.
- An account can be in a room once. Joining from another tab or device ends the older one.

## Backend API

Everything except `/api/auth/*` needs a login and answers `401` without one.

| Method | Route | Purpose |
|---|---|---|
| POST | `/api/auth/register` | Create an account (`email`, `password`, `displayName`), waiting for approval |
| POST | `/api/auth/login` | Log in (`email`, `password`) |
| POST | `/api/auth/forgot` | Email a password reset link (`email`) |
| POST | `/api/auth/reset` | Set a new password (`token`, `password`) |
| POST | `/api/auth/logout` | Log out this browser |
| GET  | `/api/auth/me` | The logged-in user |
| GET  | `/api/config` | ICE servers (Cloudflare STUN, plus TURN when configured) |
| GET  | `/api/rooms` | Rooms you can join, and who is in them |
| POST | `/api/sessions/new?room={id}` | Create an SFU session (you must be in the room) |
| POST | `/api/sessions/{id}/tracks/new` | Push local tracks or pull remote ones |
| PUT  | `/api/sessions/{id}/renegotiate` | Send SDP answer after a pull |
| PUT  | `/api/sessions/{id}/tracks/close` | Stop tracks |
| GET  | `/api/sessions/{id}` | Session state |
| WS   | `/api/rooms/{id}/ws?client=…&rejoin=…` | Room presence / signaling |
| GET  | `/api/admin/overview` | All accounts and rooms (admins only, like the rest below) |
| PATCH, DELETE | `/api/admin/users/{id}` | `approve`, `isAdmin`, `disabled`, `email`; or delete |
| POST | `/api/admin/rooms` | Create a room (`name`) |
| PATCH, DELETE | `/api/admin/rooms/{id}` | Rename (`name`) or delete |
| PUT, DELETE | `/api/admin/rooms/{id}/members/{user}` | Give or take away access |

WebSocket messages (JSON, `type` field):
client → server `publish`, `unpublish`, `state`, `chat`, `ping`;
server → client `welcome`, `peer-joined`, `peer-replaced`, `peer-updated`, `peer-left`, `chat`, `error`,
`pong`, `bye` (you are out, don't reconnect).

An SFU session can only be changed by the account that created it. Who is in a call lives in memory;
after a server restart everyone rejoins by themselves.

## TODO:

- Changing a password while logged in
- Automatically set first registered user as an admin
- Speaker selection, simulcast
- Making admin user can access admin panel without disconnecting/opening new tab
- Test higher bit-rate limit
- Test the Windows and Android apps on real devices; macOS and Linux desktop builds
- Android screen sharing (needs a native screen-capture plugin)
