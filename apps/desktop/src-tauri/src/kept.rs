//! The vault's sealed file (../src/vault.ts says what is in it): one file in
//! the app's own folder, read and written whole. Nothing here can open it:
//! the worker seals and opens it, and this only moves the text.
//!
//! The folder is the system's place for an app's data, named by the app's id
//! (`~/Library/Application Support/com.keyrook.passhold.desktop`,
//! `%APPDATA%\com.keyrook.passhold.desktop`, `$XDG_DATA_HOME/…`), for its owner
//! alone: `700` and `600` on macOS and Linux; on Windows the user's profile,
//! whose access list already names only its owner and the system.

use std::fs;
use std::io::Write;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

const FILE: &str = "vault.json";
/// Far above any vault: the payload is items and their sealed history, never files.
const LIMIT: usize = 64 * 1024 * 1024;

fn folder(app: &AppHandle) -> Result<PathBuf, String> {
    let folder = app.path().app_data_dir().map_err(|error| error.to_string())?;
    fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&folder, fs::Permissions::from_mode(0o700)).map_err(|error| error.to_string())?;
    }
    Ok(folder)
}

#[tauri::command]
pub fn vault_read(app: AppHandle) -> Result<Option<String>, String> {
    match fs::read_to_string(folder(&app)?.join(FILE)) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

/// Written beside the file and moved over it: a write cut short by a crash leaves the file before it, never half of one.
#[tauri::command]
pub fn vault_write(app: AppHandle, text: String) -> Result<(), String> {
    if text.len() > LIMIT {
        return Err("That is larger than any vault.".into());
    }
    let folder = folder(&app)?;
    let fresh = folder.join(format!("{FILE}.new"));
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&fresh).map_err(|error| error.to_string())?;
    file.write_all(text.as_bytes()).map_err(|error| error.to_string())?;
    file.sync_all().map_err(|error| error.to_string())?;
    drop(file);
    fs::rename(&fresh, folder.join(FILE)).map_err(|error| error.to_string())
}

#[tauri::command]
pub fn vault_forget(app: AppHandle) -> Result<(), String> {
    match fs::remove_file(folder(&app)?.join(FILE)) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.to_string()),
        _ => Ok(()),
    }
}
