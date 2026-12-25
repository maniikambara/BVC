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

## Features

**Rooms and calls**
- Admins create rooms and add people. Everyone sees only the rooms they were added to, with who is in
  the call right now
- Camera and microphone preview before joining. Rejoins by itself after a network problem
- Layouts: everyone, gaming, stream focus, minimal. Pin a person or a shared screen, choose the number
  of columns, hide other people's cameras
- Several shared screens at once, with presets or your own size, frame rate and bitrate; change what you
  share without stopping; see who watches; ask someone to share; stop watching to save data
- A room can allow only admins to share a screen. This stops the button and tracks that say they are a
  screen; a modified client could still send its screen as a camera
- In a call: polls, a countdown, a wheel and tic-tac-toe

**People and chat**
- Friends: search by name or friend code, requests, favourites, block, status (online, idle, busy,
  invisible), rooms you share, invitations to a room
- Chat in every room and with friends, also outside a call: reply, edit, delete, mentions, typing,
  unread counts, formatting, pictures, GIFs you uploaded before, files up to 8 MB, link previews
- Notifications with a sound, volume, privacy and mute per chat

**Sound**
- Microphone presets, boost, voice gate, level meter and a test recording, kept per microphone.
  Push to talk, hold or toggle
- For each person: volume from 0 to 200 %, left or right, mute for me. Output volume, deafen, quieter
  screens while someone talks, voices only, voices from where the tiles are

**Settings and account**
- Themes (device, dark, light, black, midnight, ocean), accent colour, background picture, text size,
  less motion, less effects, own shortcuts with a warning when two are the same
- Change your password, see and log out other devices, ask to delete your account
- Connection quality, ping, loss and jitter, and a report to copy that holds no names or addresses
- Admin panel: accounts, rooms, and how the SFU is doing

**Not there yet:** background effects other than blur, noise removal beyond what the browser has, a
quality choice per person (needs simulcast in the SFU), recording, community events. What the SFU
needs for these is in [docs/BSFU-PANDUAN.md](docs/BSFU-PANDUAN.md) (Indonesian).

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
Cargo.toml            workspace of the server
server/src/
  main.rs             router, static file serving, security headers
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
  events.rs           /api/events: friends' status, messages and notifications
  social.rs           friends, blocks, search, invitations, notifications
  chat.rs, files.rs   messages, uploads
  preview.rs          link previews (never for addresses in a private network)
  account.rs          password, logged-in devices, account deletion requests
  profile.rs          name and picture
  activities.rs       polls, countdown, wheel, tic-tac-toe
  limit.rs, security.rs  rate limits, headers and origin checks
web/
  index.html, css/style.css
  js/sfu.js           WebRTC + SFU client (push / pull / close tracks)
  js/app.js           login, lobby & call UI, reconnecting
  js/social.js, chat.js, live.js, panel.js   people, chat, live events, the panel in a call
  js/audio.js, mic.js, gate-worklet.js       what you hear, what you send
  js/settings.js, prefs.js, hotkeys.js       settings, kept in this browser
  js/stream.js, quality.js, mini.js          screen sharing, connection, the small window
  js/admin.js         admin panel
  js/api.js           backend requests and small UI helpers
server/migrations/    SQL to run in your database (001 to 004 in order)
desktop/              Windows app (Tauri 2), with its own Cargo workspace
mobile/               Android app (Capacitor 6)
.github/workflows/    builds and releases both apps
```

## Desktop and Android apps

Both apps open your BVC server in their own window, so they need a server on `https://`. The web client
isn't inside them: after you update the server, the apps show the new version too. The apps themselves
update from your GitHub releases.

### Release on GitHub

Set up once, in the repository's **Settings → Secrets and variables → Actions**:

1. Create the key that signs the Android app, and choose a password for it (`keytool` comes with Java):

   ```shell
   keytool -genkeypair -keystore bvc.jks -alias bvc -keyalg RSA -keysize 4096 -validity 10000 -dname "CN=BVC"
   base64 -w0 bvc.jks
   ```

   Keep `bvc.jks` and its password safe and out of git. Android only installs an update that is signed
   with the same key.
2. Create the key that signs updates of the Windows app, and choose a password for it:

   ```shell
   npx @tauri-apps/cli@2 signer generate -w bvc-update.key
   ```

   Keep `bvc-update.key` and its password safe too. Without them, installed Windows apps can't update.
3. Add these as repository variables and secrets:

   | | Name | Value |
   |---|---|---|
   | Variable | `BVC_SERVER_URL` | The address people open BVC at, like `https://call.example.com` |
   | Variable | `UPDATE_PUBLIC_KEY` | The text in `bvc-update.key.pub` |
   | Secret | `UPDATE_PRIVATE_KEY` | The text in `bvc-update.key` |
   | Secret | `UPDATE_PRIVATE_KEY_PASSWORD` | Its password |
   | Secret | `ANDROID_KEYSTORE` | The output of the `base64` command |
   | Secret | `ANDROID_KEYSTORE_PASSWORD` | The password of `bvc.jks` |

Then push a tag for each release. The version comes from the tag:

```shell
git tag v0.2.0
git push origin v0.2.0
```

The workflow builds `BVC_0.2.0_x64-setup.exe` and `BVC_0.2.0.apk` and puts them on the **Releases** page.
To only try the build, use **Actions → Release → Run workflow** and download the files from the run.

### Updates

Installed apps update to the release that GitHub marks as **Latest**. The repository has to be public,
because the apps download from it without a login.

- **Windows:** looks for an update each time it starts, installs it and opens again. This takes a few
  seconds.
- **Android:** looks when you open the app, at most once an hour and never during a call, and asks before
  it updates. The first time, Android wants you to allow BVC to install apps.

Trial builds and apps you build yourself don't update.

### Build on your computer

```shell
# Windows app, needs Rust and Node. The installer ends up in target/release/bundle/nsis/
cd desktop
npx @tauri-apps/cli@2 build

# Android app, needs Node, JDK 17 and the Android SDK. Run it on an emulator or a phone
cd mobile
npm ci
BVC_SERVER_URL=https://call.example.com npm run android:add
cd android && ./gradlew installDebug
```

### Good to know

- Windows app built without `BVC_SERVER_URL`: it asks for the address once. To change it, restart the
  app and click the address while it says "Connecting…".
- The installer isn't code-signed, so Windows SmartScreen warns the first time.
- The Windows app has an icon in the tray: mute, deafen, keep on top, and keep running when the window is
  closed (off at first). Its shortcuts also work in a game: `Ctrl+Alt+M` mute, `Ctrl+Alt+D` deafen,
  `Ctrl+Alt+T` hold to talk (with push to talk on), `Ctrl+Alt+B` show or hide. Change them from the tray.
- The Android app can watch a shared screen but not share its own.
- A call in the Android app goes on while the phone is locked or another app is open, but the camera
  pauses. If the phone still ends calls, set BVC's battery use to **Unrestricted** in Android's settings.
- In a phone's browser, locking the screen can still end the call. Use the app there.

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
- Changing the password asks for the old one and logs out every other device.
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
| PATCH | `/api/me` | Name, about, status, colour |
| POST | `/api/me/password`, `/api/me/delete` | Change the password; ask an admin to delete the account |
| GET, DELETE | `/api/me/sessions`, `/api/me/sessions/{id}` | Logged-in devices |
| GET | `/api/users?q=`, `/api/users/{id}` | Search, one profile |
| GET, PUT, PATCH, DELETE | `/api/friends`, `/api/friends/{id}` | Friends and requests |
| PUT, DELETE | `/api/blocks/{id}` | Block, unblock |
| GET, DELETE, PUT | `/api/notifications`, `/api/notifications/read` | Notifications |
| GET, POST | `/api/chat/{room or dm}/{id}` | Messages; `PUT …/read`, `PUT …/files?name=`, `POST …/gifs` |
| PATCH, DELETE | `/api/messages/{id}` | Edit or delete a message |
| GET | `/api/files/{id}`, `/api/preview?url=` | A file you may see, a link preview |
| POST | `/api/rooms/{id}/invites/{user}` | Invite a friend who may join the room |
| WS | `/api/events` | Status, messages and notifications |
| GET | `/api/admin/health` | People online, calls, SFU |
| GET  | `/api/admin/overview` | All accounts and rooms (admins only, like the rest below) |
| PATCH, DELETE | `/api/admin/users/{id}` | `approve`, `isAdmin`, `disabled`, `email`; or delete |
| POST | `/api/admin/rooms` | Create a room (`name`) |
| PATCH, DELETE | `/api/admin/rooms/{id}` | `name`, `adminScreens`; or delete |
| PUT, DELETE | `/api/admin/rooms/{id}/members/{user}` | Give or take away access |

WebSocket messages (JSON, `type` field):
client → server `publish`, `unpublish`, `state`, `chat`, `ping`;
server → client `welcome`, `peer-joined`, `peer-replaced`, `peer-updated`, `peer-left`, `chat`, `error`,
`pong`, `bye` (you are out, don't reconnect).

An SFU session can only be changed by the account that created it. Who is in a call lives in memory;
after a server restart everyone rejoins by themselves.

### Where things are stored

- On the server: the display name, and the profile picture (a 256x256 PNG that the server makes
  from what you upload, so metadata and hidden data in the file are dropped). Pictures are only
  served to signed-in accounts. Run `server/migrations/003_profile.sql` once.
- On the server too: friends, blocks, messages, notifications, and files in the chat. Files are kept in the
  database under random names, checked by content, and only served to people who can read that chat. Run
  `server/migrations/004_social.sql` once.
- On this device only: everything in Settings, the volume of each person and the output volume.
  Volumes are kept by account, so a new name keeps them. "Mute for me" and deafen last until the page
  closes, and nothing about them is sent to anyone: they never change what others hear.

## TODO:

- Automatically set first registered user as an admin
- Simulcast
- Test higher bit-rate limit
- Desktop app for macOS and Linux
- Android: screen sharing, own app icon
- Quality per person, recording, community events
