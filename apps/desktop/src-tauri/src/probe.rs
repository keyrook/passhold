//! D0's checks, the app's side (../src/probe.ts is the window's): only in a
//! build with the `probe` feature, made by `npm run probe`. The window says
//! what it found; this writes it where `PASSHOLD_DESKTOP_PROBE` says and
//! quits. If the window says nothing in time — it navigated away, or hung —
//! what it said so far is written, marked so, and the app quits with an error.

use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Manager, State};

/// How long the checks may take in all, unless their phase says (`watch`, in seconds): the hidden window alone is 30 seconds.
const WATCH: Duration = Duration::from_secs(240);

pub struct Probe {
    out: PathBuf,
    /// What the checks run with, as scripts/probe.ts gives it: the phase, the test accounts, the secrets to look for.
    given: Value,
    partial: Mutex<Option<Value>>,
}

impl Probe {
    pub fn from_env() -> Self {
        let out = std::env::var_os("PASSHOLD_DESKTOP_PROBE").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("probe.json"));
        let given = std::env::var("PASSHOLD_PROBE_CONFIG").ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_else(|| json!({}));
        Probe { out, given, partial: Mutex::new(None) }
    }
}

fn write(out: &PathBuf, report: &Value) {
    if let Some(folder) = out.parent() {
        let _ = std::fs::create_dir_all(folder);
    }
    let _ = std::fs::write(out, format!("{}\n", serde_json::to_string_pretty(report).unwrap_or_default()));
}

/// What the checks run with, and the system and the app's folder as Rust names them.
#[tauri::command]
pub fn probe_config(app: AppHandle, probe: State<Probe>) -> Value {
    let mut given = probe.given.clone();
    given["os"] = json!(std::env::consts::OS);
    given["arch"] = json!(std::env::consts::ARCH);
    given["dataDir"] = json!(app.path().app_data_dir().ok().map(|folder| folder.display().to_string()));
    given
}

/// What was found so far, kept for the watch to write if the window never finishes.
#[tauri::command]
pub fn probe_partial(probe: State<Probe>, report: Value) {
    *probe.partial.lock().unwrap() = Some(report);
}

/// Everything found: written, and the app quits.
#[tauri::command]
pub fn probe_report(app: AppHandle, probe: State<Probe>, report: Value) {
    write(&probe.out, &report);
    app.exit(0);
}

#[tauri::command]
pub fn probe_refused() -> usize {
    crate::REFUSED.load(std::sync::atomic::Ordering::SeqCst)
}

/// Waits here, not in the window: what the window does meanwhile is what is being watched.
#[tauri::command]
pub async fn probe_wait(ms: u64) {
    let _ = tauri::async_runtime::spawn_blocking(move || std::thread::sleep(Duration::from_millis(ms.min(120_000)))).await;
}

#[tauri::command]
pub fn probe_window(app: AppHandle, visible: bool) -> Result<(), String> {
    let window = app.get_webview_window("main").ok_or("no window")?;
    if visible {
        window.show().map_err(|error| error.to_string())
    } else {
        window.hide().map_err(|error| error.to_string())
    }
}

pub fn watch(app: AppHandle) {
    let watch = app.state::<Probe>().given.get("watch").and_then(Value::as_u64).map(Duration::from_secs).unwrap_or(WATCH);
    std::thread::spawn(move || {
        std::thread::sleep(watch);
        let probe = app.state::<Probe>();
        let mut report = probe.partial.lock().unwrap().clone().unwrap_or_else(|| json!({}));
        report["timedOut"] = json!(true);
        write(&probe.out, &report);
        std::process::exit(3);
    });
}

/// The same word the app sends when the screen locks or the computer sleeps (watch.rs), sent now: the window must lock as it would then.
#[tauri::command]
pub fn probe_lock(app: AppHandle) {
    use tauri::Emitter;
    let _ = app.emit(crate::watch::LOCK_EVENT, "probe");
}

/// The updater, pointed at one of the stage's lists (`__updates/<list>.json`): what it announces, and whether its file was taken —
/// downloaded and its signature checked, never installed.
#[tauri::command]
pub async fn probe_update(app: AppHandle, list: String) -> Value {
    use tauri_plugin_updater::UpdaterExt;
    if !list.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-') {
        return json!({ "error": "not a list" });
    }
    let endpoint = match format!("{}/__updates/{list}.json", env!("PASSHOLD_API")).parse() {
        Ok(endpoint) => endpoint,
        Err(error) => return json!({ "error": format!("{error}") }),
    };
    let updater = match app.updater_builder().endpoints(vec![endpoint]).and_then(|builder| builder.build()) {
        Ok(updater) => updater,
        Err(error) => return json!({ "error": error.to_string() }),
    };
    match updater.check().await {
        Ok(None) => json!({ "update": null }),
        Ok(Some(update)) => match update.download(|_, _| {}, || {}).await {
            Ok(bytes) => json!({ "update": update.version, "taken": bytes.len() }),
            Err(error) => json!({ "update": update.version, "refused": error.to_string() }),
        },
        Err(error) => json!({ "refused": error.to_string() }),
    }
}

/// What the checks' runner says to do next, written to `PASSHOLD_PROBE_SIGNAL` (scripts/probe.ts): its
/// number and its word, or nothing yet.
#[tauri::command]
pub fn probe_signal() -> Option<String> {
    std::env::var_os("PASSHOLD_PROBE_SIGNAL").and_then(|path| std::fs::read_to_string(path).ok()).map(|text| text.trim().to_string()).filter(|text| !text.is_empty())
}

/// Done what the runner said, and what came of it, for it to read beside its signal.
#[tauri::command]
pub fn probe_ack(said: Value) {
    if let Some(path) = std::env::var_os("PASSHOLD_PROBE_SIGNAL") {
        let mut ack = PathBuf::from(path);
        ack.set_extension("ack");
        // Written beside it, then renamed into place: the runner polls for the file and would read it half written
        // (seen under Rosetta, where the Intel half runs slower).
        let mut part = ack.clone();
        part.set_extension("ack.part");
        if std::fs::write(&part, serde_json::to_string(&said).unwrap_or_default()).is_ok() {
            let _ = std::fs::rename(part, ack);
        }
    }
}

/// Touch ID where no finger can be given (D3): a key made as every key is, asking for a finger, opened with
/// no question allowed. The Secure Enclave must refuse; what it said is reported, and "opened" is a failure.
#[tauri::command]
pub async fn probe_touch() -> Value {
    #[cfg(target_os = "macos")]
    {
        match tauri::async_runtime::spawn_blocking(crate::touch::mac::without_a_finger).await {
            Ok(Ok(said)) => json!({ "said": said }),
            Ok(Err(error)) => json!({ "error": error }),
            Err(error) => json!({ "error": error.to_string() }),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        json!({ "error": "no Touch ID here" })
    }
}

/// Touch ID's answers forged from now on, or real again (`touch.rs`, `FORGE`).
#[tauri::command]
pub fn probe_touch_forge(on: bool) {
    crate::touch::FORGE.store(on, std::sync::atomic::Ordering::SeqCst);
}
