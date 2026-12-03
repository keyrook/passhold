//! Passhold for desktop (docs/security.md). The window is the web vault's
//! screens and worker, bundled into the program; this is its body: the
//! window and where it may go, the tray, the one way out to the account's
//! server (fetch.rs), the vault's sealed file (kept.rs), the person's own
//! browser (browser.rs), what locks the vault from outside (watch.rs),
//! Windows Hello (hello.rs), Touch ID (touch.rs), updates (updates.rs), and the doors other programs
//! knock at (doors.rs): the SSH agent's (agent.rs) and the command line's
//! (cli.rs). It holds no key of the account's and runs none of its flows.

// No console window beside the app on Windows, in a release build.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agent;
mod browser;
mod cli;
mod doors;
mod fetch;
mod hello;
mod kept;
#[cfg(feature = "probe")]
mod probe;
mod touch;
mod updates;
mod watch;

use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder, Wry, WindowEvent};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};

/// Navigations the window asked for and was refused. Only a link of Keyrook's is ever followed, and that in the person's browser.
pub static REFUSED: AtomicUsize = AtomicUsize::new(0);

/// The mark drawn for the Mac's menu bar: black on clear, so macOS draws it in the menu bar's own colour (scripts/build.mjs makes it from the kit's mark).
#[cfg(target_os = "macos")]
const TRAY_TEMPLATE: &[u8] = include_bytes!(env!("PASSHOLD_TRAY_ICON"));

/// The window's own pages, as each system's web view names them: `tauri://localhost` on macOS and
/// Linux, `http://tauri.localhost` on Windows. Anywhere else, the window does not go.
fn own(url: &tauri::Url) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" => url.host_str() == Some("tauri.localhost"),
        _ => false,
    }
}

/// A link away from the window: Keyrook's own opens in the person's browser; nothing opens in the window.
fn leave(url: &tauri::Url) {
    REFUSED.fetch_add(1, Ordering::SeqCst);
    if browser::keyrooks(url) {
        browser::open(url.as_str());
    }
}

pub fn show(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// What the app keeps of its own beside the vault, in its folder: not secret, and nothing of the vault's.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Settings {
    check_updates: bool,
    /// The SSH agent listens while the app runs, unless its owner turned it off in the tray.
    #[serde(default = "on")]
    ssh_agent: bool,
}

fn on() -> bool {
    true
}

impl Default for Settings {
    fn default() -> Self {
        Settings { check_updates: true, ssh_agent: true }
    }
}

fn settings_path(app: &AppHandle) -> Option<std::path::PathBuf> {
    app.path().app_data_dir().ok().map(|folder| folder.join("settings.json"))
}

fn settings(app: &AppHandle) -> Settings {
    settings_path(app).and_then(|path| std::fs::read_to_string(path).ok()).and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default()
}

fn save_settings(app: &AppHandle, settings: &Settings) {
    if let Some(path) = settings_path(app) {
        let _ = path.parent().map(std::fs::create_dir_all);
        let _ = std::fs::write(path, serde_json::to_string(settings).unwrap_or_default());
    }
}

/// The tray's items that change: whether it opens at login, whether it checks for updates, and an update found.
struct Tray {
    login: CheckMenuItem<Wry>,
    updates: CheckMenuItem<Wry>,
    update: MenuItem<Wry>,
    agent: CheckMenuItem<Wry>,
}

/// An update found: said in the tray, installed only on a click there.
fn found(app: &AppHandle, version: &str) {
    if let Some(tray) = app.try_state::<Mutex<Tray>>() {
        let tray = tray.lock().unwrap();
        let _ = tray.update.set_text(format!("Install Passhold {version} and restart"));
        let _ = tray.update.set_enabled(true);
    }
}

fn look_for_updates(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        if let Ok(Some(update)) = updates::check(&app).await {
            found(&app, &update.version);
        }
    });
}

fn tray(app: &tauri::App) -> tauri::Result<()> {
    let handle = app.handle();
    let open = MenuItem::with_id(app, "open", "Open Passhold", true, None::<&str>)?;
    let lock = MenuItem::with_id(app, "lock", "Lock", true, None::<&str>)?;
    let opens_at_login = handle.autolaunch().is_enabled().unwrap_or(false);
    let login = CheckMenuItem::with_id(app, "login", "Open at login", true, opens_at_login, None::<&str>)?;
    let updates = CheckMenuItem::with_id(app, "updates", "Check for updates", updates::CHECKS, updates::CHECKS && settings(handle).check_updates, None::<&str>)?;
    let update = MenuItem::with_id(app, "update", "No update", false, None::<&str>)?;
    let agent = CheckMenuItem::with_id(app, "agent", "SSH agent", true, settings(handle).ssh_agent, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Passhold", true, None::<&str>)?;
    let line = PredefinedMenuItem::separator(app)?;
    let line_two = PredefinedMenuItem::separator(app)?;
    // The menu names nothing of the vault's: any program can read a menu, and a screen reader reads it aloud.
    let menu = Menu::with_items(app, &[&open, &lock, &line, &agent, &login, &updates, &update, &line_two, &quit])?;
    app.manage(Mutex::new(Tray { login, updates, update, agent }));

    let mut tray = TrayIconBuilder::with_id("passhold").tooltip("Passhold").menu(&menu).on_menu_event(|app, event| match event.id().as_ref() {
        "open" => show(app),
        "lock" => {
            let _ = app.emit(watch::LOCK_EVENT, "asked");
        }
        "login" => {
            let manager = app.autolaunch();
            let on = manager.is_enabled().unwrap_or(false);
            let _ = if on { manager.disable() } else { manager.enable() };
            if let Some(tray) = app.try_state::<Mutex<Tray>>() {
                let _ = tray.lock().unwrap().login.set_checked(manager.is_enabled().unwrap_or(false));
            }
        }
        "updates" => {
            let mut kept = settings(app);
            kept.check_updates = !kept.check_updates;
            save_settings(app, &kept);
            if let Some(tray) = app.try_state::<Mutex<Tray>>() {
                let _ = tray.lock().unwrap().updates.set_checked(kept.check_updates);
            }
            if kept.check_updates {
                look_for_updates(app.clone());
            }
        }
        "agent" => {
            let mut kept = settings(app);
            kept.ssh_agent = !kept.ssh_agent;
            save_settings(app, &kept);
            agent::turn(app, kept.ssh_agent);
            if let Some(tray) = app.try_state::<Mutex<Tray>>() {
                let _ = tray.lock().unwrap().agent.set_checked(kept.ssh_agent);
            }
        }
        "update" => {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = updates::install(&app).await;
            });
        }
        "quit" => app.exit(0),
        _ => {}
    });
    #[cfg(target_os = "macos")]
    {
        tray = tray.icon_templated(tauri::image::Image::from_bytes(TRAY_TEMPLATE)?);
    }
    #[cfg(not(target_os = "macos"))]
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

fn main() {
    let mut builder = tauri::Builder::default().plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, None));
    if updates::CHECKS {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }
    #[cfg(feature = "probe")]
    let builder = builder.manage(probe::Probe::from_env()).invoke_handler(tauri::generate_handler![
        fetch::account_fetch,
        kept::vault_read,
        kept::vault_write,
        kept::vault_forget,
        browser::provider_sign_in,
        hello::hello_available,
        hello::hello_sign,
        hello::hello_forget,
        touch::touch_available,
        touch::touch_make,
        touch::touch_open,
        doors::door_answer,
        doors::window_show,
        agent::agent_status,
        agent::agent_configure,
        agent::known_hosts,
        cli::cli_forget,
        probe::probe_config,
        probe::probe_partial,
        probe::probe_report,
        probe::probe_refused,
        probe::probe_wait,
        probe::probe_window,
        probe::probe_lock,
        probe::probe_update,
        probe::probe_signal,
        probe::probe_ack,
        probe::probe_touch,
        probe::probe_touch_forge,
    ]);
    #[cfg(not(feature = "probe"))]
    let builder = builder.invoke_handler(tauri::generate_handler![
        fetch::account_fetch,
        kept::vault_read,
        kept::vault_write,
        kept::vault_forget,
        browser::provider_sign_in,
        hello::hello_available,
        hello::hello_sign,
        hello::hello_forget,
        touch::touch_available,
        touch::touch_make,
        touch::touch_open,
        doors::door_answer,
        doors::window_show,
        agent::agent_status,
        agent::agent_configure,
        agent::known_hosts,
        cli::cli_forget,
    ]);

    let app = builder
        .manage(doors::Pending::default())
        .manage(agent::Agent::default())
        .manage(cli::Handed::default())
        .setup(|app| {
            let page = if cfg!(feature = "probe") { "probe.html" } else { "index.html" };
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App(page.into()))
                .title("Passhold")
                .inner_size(1040.0, 720.0)
                .min_inner_size(400.0, 560.0)
                .on_navigation(|url| {
                    let ours = own(url);
                    if !ours {
                        leave(url);
                    }
                    ours
                })
                // No second window, of anything: left to each web view, WebView2 would open one of its own.
                .on_new_window(|url, _| {
                    leave(&url);
                    NewWindowResponse::Deny
                })
                .build()?;
            tray(app)?;
            watch::watch(app.handle().clone());
            // The doors other programs knock at: each answered by the window, and only while it is open.
            if settings(app.handle()).ssh_agent {
                agent::start(app.handle().clone());
            }
            cli::start(app.handle().clone());
            if updates::CHECKS && settings(app.handle()).check_updates {
                look_for_updates(app.handle().clone());
            }
            #[cfg(feature = "probe")]
            probe::watch(app.handle().clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the window hides it: the app and the worker in it go on while it runs, for the SSH
            // agent and the command line to come. Quit is in the tray.
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("Passhold could not start");

    app.run(|app, event| {
        // The Dock icon, clicked with the window hidden, shows it again.
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen { .. } = event {
            show(app);
        }
        // Quitting ends every unlock the app handed a terminal, and takes its sockets away.
        if let tauri::RunEvent::Exit = event {
            cli::forget(app);
            agent::stop(app);
            cli::stop();
        }
    });
}
