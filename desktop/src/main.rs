//! BVC desktop app: a window that opens your BVC server, so logins, cookies and WebSockets work
//! exactly as in a browser tab.
//!
//! The server's address comes from, in order:
//!   1. `BVC_SERVER_URL` when the app starts (for testing),
//!   2. `BVC_SERVER_URL` when the app was built,
//!   3. the page in `ui/`, which asks for it once and remembers it.
//!
//! Released apps update themselves when they start. The release workflow adds the settings for
//! that, so an app you build yourself doesn't update.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod shell;

use std::{sync::Mutex, time::Duration};

use tauri::{
    webview::{NewWindowResponse, PageLoadEvent},
    Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_updater::UpdaterExt;

fn server_url() -> Option<Url> {
    let address = std::env::var("BVC_SERVER_URL")
        .ok()
        .or_else(|| option_env!("BVC_SERVER_URL").map(str::to_owned))?;
    let url = Url::parse(address.trim()).ok()?;
    // The camera and microphone only work on https, except on this computer.
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1"));
    (url.scheme() == "https" || (url.scheme() == "http" && local)).then_some(url)
}

/// Install a newer version if there is one. That closes the app and starts the new version, so
/// this only returns when there is nothing to install.
async fn update(window: &WebviewWindow) -> tauri_plugin_updater::Result<()> {
    let updater = window
        .updater_builder()
        .timeout(Duration::from_secs(5))
        .build()?;
    let Some(mut update) = updater.check().await? else {
        return Ok(());
    };
    update.timeout = Some(Duration::from_secs(120)); // for the download
    let _ = window.eval(format!("show('Updating to version {}…')", update.version));
    update.download_and_install(|_, _| {}, || {}).await
}

/// Runs when `ui/update.html` has loaded: update, or go on to the server.
async fn update_then_open(window: WebviewWindow, update_page: Url) {
    // Without an internet connection or a release, the installed version has to do.
    if let Err(error) = update(&window).await {
        eprintln!("could not update: {error}");
    }
    let next = server_url().or_else(|| update_page.join("index.html").ok());
    if let Some(url) = next {
        let _ = window.navigate(url);
    }
}

/// The page in the main window, to tell windows of BVC from links to other websites.
#[derive(Default)]
struct Page(Mutex<Option<Url>>);

/// A chat in its own window opens in the app. Links open in the browser, where people see the
/// address and where the website can't use the permissions of BVC.
fn new_window(app: &tauri::AppHandle, url: Url) -> NewWindowResponse<tauri::Wry> {
    let ours = app
        .state::<Page>()
        .0
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|page| page.origin() == url.origin());
    if ours && url.path().starts_with("/chat/") {
        // The webview's own windows stay open after the app has closed, so this makes one of ours.
        // It can't be made right here: the webview is waiting for the answer.
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(error) = open_chat(&app, url) {
                eprintln!("could not open a window: {error}");
            }
        });
    } else if matches!(url.scheme(), "https" | "http") {
        let _ = tauri_plugin_opener::open_url(url.as_str(), None::<&str>);
    }
    NewWindowResponse::Deny
}

fn open_chat(app: &tauri::AppHandle, url: Url) -> tauri::Result<()> {
    // One window for each chat: /chat/room/1 is chat-room-1.
    let label: String = url.path()[1..]
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    if let Some(window) = app.get_webview_window(&label) {
        window.unminimize()?;
        return window.set_focus();
    }
    let handle = app.clone();
    WebviewWindowBuilder::new(app, label, WebviewUrl::External(url))
        .title("BVC chat")
        .inner_size(420.0, 640.0)
        .min_inner_size(320.0, 400.0)
        .on_new_window(move |url, _| new_window(&handle, url))
        .build()?;
    Ok(())
}

fn main() {
    tauri::Builder::default()
        // Installing an update closes every BVC window, so a second one could end a call.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            shell::show(app);
        }))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .manage(Page::default())
        .setup(|app| {
            let page = if app.config().plugins.0.contains_key("updater") {
                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
                WebviewUrl::App("update.html".into())
            } else {
                match server_url() {
                    Some(url) => WebviewUrl::External(url),
                    None => WebviewUrl::App("index.html".into()),
                }
            };
            let handle = app.handle().clone();
            let window = WebviewWindowBuilder::new(app, "main", page)
                .title("BVC")
                .inner_size(1280.0, 800.0)
                .min_inner_size(360.0, 520.0)
                .on_new_window(move |url, _| new_window(&handle, url))
                .on_page_load(|window, page| {
                    *window.state::<Page>().0.lock().unwrap() = Some(page.url().clone());
                    let ours = page.url().host_str() == Some("tauri.localhost");
                    if ours
                        && page.url().path() == "/update.html"
                        && page.event() == PageLoadEvent::Finished
                    {
                        tauri::async_runtime::spawn(update_then_open(window, page.url().clone()));
                    }
                })
                .build()?;
            let app = app.handle().clone();
            window.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    if shell::closes_to_tray(&app) {
                        api.prevent_close();
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.hide();
                        }
                    } else {
                        app.exit(0); // also closes a chat in its own window
                    }
                }
            });
            shell::start(window.app_handle())?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("could not start BVC");
}
