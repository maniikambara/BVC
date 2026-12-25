//! What a browser tab can't do: an icon in the tray, a window that stays on top, and shortcuts
//! that work while a game has the keyboard.
//!
//! The page can't call any of this. The app only asks the page to press one of its own buttons,
//! with the fixed scripts in [`press`] and [`talk`].

use std::{collections::BTreeMap, fs, path::PathBuf, sync::Mutex};

use serde::{Deserialize, Serialize};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, WebviewWindow, Wry,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

/// The actions that can have a shortcut: the name in the settings file, the text in the tray menu
/// and the keys it starts with.
const ACTIONS: [(&str, &str, &str); 4] = [
    ("mic", "Mute or unmute", "Ctrl+Alt+M"),
    ("deafen", "Deafen or hear again", "Ctrl+Alt+D"),
    ("talk", "Push to talk (hold)", "Ctrl+Alt+T"),
    ("window", "Show or hide BVC", "Ctrl+Alt+B"),
];

/// Saved as `desktop.json` in the settings folder of the app. Anything missing gets its default.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(default)]
struct Settings {
    /// Off at first: closing the window ends a call, as people expect.
    close_to_tray: bool,
    always_on_top: bool,
    /// Action to keys. Empty keys turn the shortcut off.
    shortcuts: BTreeMap<String, String>,
}

impl Settings {
    fn parse(text: &str) -> Self {
        let mut settings: Self = serde_json::from_str(text).unwrap_or_default();
        settings
            .shortcuts
            .retain(|name, _| ACTIONS.iter().any(|a| a.0 == name));
        for (name, _, keys) in ACTIONS {
            settings
                .shortcuts
                .entry(name.into())
                .or_insert_with(|| keys.into());
        }
        settings
    }
}

pub struct Shell {
    settings: Mutex<Settings>,
    /// The menu items that show the keys, in the order of [`ACTIONS`].
    items: Vec<MenuItem<Wry>>,
}

fn file(app: &AppHandle) -> Option<PathBuf> {
    Some(app.path().app_config_dir().ok()?.join("desktop.json"))
}

fn load(app: &AppHandle) -> Settings {
    let text = file(app).and_then(|path| fs::read_to_string(path).ok());
    Settings::parse(&text.unwrap_or_default())
}

fn save(app: &AppHandle, settings: &Settings) {
    let Some(path) = file(app) else { return };
    let text = serde_json::to_string_pretty(settings).unwrap_or_default();
    let saved = path
        .parent()
        .map_or(Ok(()), fs::create_dir_all)
        .and_then(|()| fs::write(&path, text));
    if let Err(error) = saved {
        eprintln!("could not save {}: {error}", path.display());
    }
}

pub fn show(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Tauri says that a window isn't focused while the page inside it has the keyboard, so ask Windows.
#[cfg(windows)]
fn in_front(window: &WebviewWindow) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    // SAFETY: the function takes nothing and only returns a handle, which is compared, not used.
    let front = unsafe { GetForegroundWindow() };
    window.hwnd().is_ok_and(|own| std::ptr::eq(own.0, front))
}

#[cfg(not(windows))]
fn in_front(window: &WebviewWindow) -> bool {
    window.is_visible().unwrap_or(false) && window.is_focused().unwrap_or(false)
}

fn show_or_hide(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    if in_front(&window) {
        let _ = window.hide();
    } else {
        show(app);
    }
}

/// Press a button of the page. `name` is one of [`ACTIONS`], never text from outside.
fn press(app: &AppHandle, name: &'static str) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.eval(format!("window.bvcShell?.command('{name}')"));
    }
}

fn talk(app: &AppHandle, down: bool) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.eval(format!("window.bvcShell?.talk({down})"));
    }
}

fn run(app: &AppHandle, action: &'static str, down: bool) {
    match action {
        "talk" => talk(app, down),
        _ if !down => {}
        "window" => show_or_hide(app),
        name => press(app, name),
    }
}

/// Listen to the keys in the settings, and say in the menu which ones work.
fn use_shortcuts(app: &AppHandle) {
    let shell = app.state::<Shell>();
    let shortcuts = shell.settings.lock().unwrap().shortcuts.clone();
    let _ = app.global_shortcut().unregister_all();
    for ((name, label, _), item) in ACTIONS.into_iter().zip(&shell.items) {
        let keys = shortcuts.get(name).map_or("", |keys| keys.trim());
        let note = if keys.is_empty() {
            "no shortcut".to_owned()
        } else {
            match keys.parse::<Shortcut>() {
                Err(_) => format!("{keys} is not a shortcut"),
                Ok(shortcut) => {
                    let used = app
                        .global_shortcut()
                        .on_shortcut(shortcut, move |app, _, event| {
                            run(app, name, event.state == ShortcutState::Pressed)
                        });
                    match used {
                        Ok(()) => keys.to_owned(),
                        Err(error) => {
                            eprintln!("no shortcut {keys}: {error}");
                            format!("{keys} is taken by another app")
                        }
                    }
                }
            }
        };
        let _ = item.set_text(format!("{label}: {note}"));
    }
}

pub fn closes_to_tray(app: &AppHandle) -> bool {
    app.try_state::<Shell>()
        .is_some_and(|shell| shell.settings.lock().unwrap().close_to_tray)
}

/// Add the tray icon and the shortcuts. The window has to exist already.
pub fn start(app: &AppHandle) -> tauri::Result<()> {
    let settings = load(app);
    if settings.always_on_top {
        if let Some(window) = app.get_webview_window("main") {
            window.set_always_on_top(true)?;
        }
    }

    let items = ACTIONS
        .iter()
        .map(|(name, label, _)| {
            MenuItem::with_id(app, *name, *label, *name != "talk", None::<&str>)
        })
        .collect::<tauri::Result<Vec<_>>>()?;
    let open = MenuItem::with_id(app, "open", "Open BVC", true, None::<&str>)?;
    let top = CheckMenuItem::with_id(
        app,
        "top",
        "Keep on top of other windows",
        true,
        settings.always_on_top,
        None::<&str>,
    )?;
    let tray = CheckMenuItem::with_id(
        app,
        "tray",
        "Closing the window keeps BVC running",
        true,
        settings.close_to_tray,
        None::<&str>,
    )?;
    let edit = MenuItem::with_id(app, "edit", "Change the shortcuts…", true, None::<&str>)?;
    let reload = MenuItem::with_id(
        app,
        "reload",
        "Use the changed shortcuts",
        true,
        None::<&str>,
    )?;
    let quit = MenuItem::with_id(app, "quit", "Quit BVC", true, None::<&str>)?;
    let lines = [
        PredefinedMenuItem::separator(app)?,
        PredefinedMenuItem::separator(app)?,
        PredefinedMenuItem::separator(app)?,
    ];
    let menu = Menu::with_items(
        app,
        &[
            &open, &lines[0], &items[0], &items[1], &items[2], &items[3], &edit, &reload,
            &lines[1], &top, &tray, &lines[2], &quit,
        ],
    )?;

    app.manage(Shell {
        settings: Mutex::new(settings),
        items,
    });
    use_shortcuts(app);

    let mut icon = TrayIconBuilder::with_id("bvc")
        .tooltip("BVC")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show(tray.app_handle());
            }
        })
        .on_menu_event(move |app, event| {
            let change = |change: &dyn Fn(&mut Settings)| {
                let shell = app.state::<Shell>();
                let mut settings = shell.settings.lock().unwrap();
                change(&mut settings);
                save(app, &settings);
            };
            match event.id().as_ref() {
                "open" => show(app),
                "mic" => press(app, "mic"),
                "deafen" => press(app, "deafen"),
                "window" => show_or_hide(app),
                "top" => {
                    let on = top.is_checked().unwrap_or(false);
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.set_always_on_top(on);
                    }
                    change(&|settings| settings.always_on_top = on);
                }
                "tray" => {
                    let on = tray.is_checked().unwrap_or(false);
                    change(&|settings| settings.close_to_tray = on);
                }
                "edit" => {
                    change(&|_| {}); // so that there is a file to open
                    if let Some(path) = file(app) {
                        let _ = tauri_plugin_opener::open_path(path, Some("notepad"));
                    }
                }
                "reload" => {
                    let shortcuts = load(app).shortcuts;
                    app.state::<Shell>().settings.lock().unwrap().shortcuts = shortcuts;
                    use_shortcuts(app);
                }
                "quit" => app.exit(0),
                _ => {}
            }
        });
    if let Some(image) = app.default_window_icon() {
        icon = icon.icon(image.clone());
    }
    icon.build(app)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_or_broken_settings_become_the_defaults() {
        for text in ["", "{", "[]", "{}"] {
            let settings = Settings::parse(text);
            assert!(!settings.close_to_tray && !settings.always_on_top);
            assert_eq!(settings.shortcuts.len(), ACTIONS.len());
        }
    }

    #[test]
    fn own_keys_stay_and_unknown_actions_go() {
        let settings = Settings::parse(r#"{"shortcuts":{"mic":"F9","talk":"","evil');x('":"F1"}}"#);
        assert_eq!(settings.shortcuts["mic"], "F9");
        assert_eq!(settings.shortcuts["talk"], "");
        assert_eq!(settings.shortcuts.len(), ACTIONS.len());
    }

    #[test]
    fn default_keys_are_valid() {
        for (_, _, keys) in ACTIONS {
            keys.parse::<Shortcut>().unwrap();
        }
    }
}
