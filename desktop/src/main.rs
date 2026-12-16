//! BVC desktop app. A native window around the BVC web client, so calls get their own taskbar
//! icon, window and updates, while the page itself is served by your BVC server (same origin,
//! so logins, cookies and WebSockets behave exactly as in a browser).
//!
//! The server address comes from, in order:
//!   1. the `BVC_SERVER_URL` environment variable (handy for testing),
//!   2. the address built into this program (`BVC_SERVER_URL=... cargo tauri build`),
//!   3. the setup page in `ui/`, which asks for it once and remembers it.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::{Url, WebviewUrl, WebviewWindowBuilder};

fn server_url() -> Option<Url> {
    let raw = std::env::var("BVC_SERVER_URL")
        .ok()
        .or_else(|| option_env!("BVC_SERVER_URL").map(str::to_owned))?;
    let url = Url::parse(raw.trim()).ok()?;
    // Cameras and microphones only work on https, except on this machine.
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1"));
    (url.scheme() == "https" || (url.scheme() == "http" && local)).then_some(url)
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let target = match server_url() {
                Some(url) => WebviewUrl::External(url),
                None => WebviewUrl::App("index.html".into()),
            };
            WebviewWindowBuilder::new(app, "main", target)
                .title("BVC")
                .inner_size(1280.0, 800.0)
                .min_inner_size(360.0, 520.0)
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("BVC desktop failed to start");
}
