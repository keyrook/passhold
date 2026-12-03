//! Updates (docs/security.md, Passhold for desktop): Tauri's updater, which
//! takes a file only if it is signed by the key this build trusts, for the
//! very version the list announces (`requireSignedVersion`), so an older
//! signed release cannot be passed off as a newer one. The key is the
//! owner's; a build made without one (`PASSHOLD_UPDATER_PUBKEY`) has no
//! updater at all. Nothing is installed without its owner's click in the
//! tray, and the check can be turned off there.

use serde::Serialize;
use tauri::AppHandle;
use tauri_plugin_updater::UpdaterExt;

#[derive(Serialize, Clone)]
pub struct Found {
    pub version: String,
}

/// Whether this build carries a key to check updates with: without one there is nothing to trust, and nothing is checked.
pub const CHECKS: bool = option_env!("PASSHOLD_UPDATER_PUBKEY").is_some();

/// What the list announces, if newer than this app and signed as it must be; nothing is downloaded yet.
pub async fn check(app: &AppHandle) -> Result<Option<Found>, String> {
    if !CHECKS {
        return Ok(None);
    }
    let update = app.updater().map_err(|error| error.to_string())?.check().await.map_err(|error| error.to_string())?;
    Ok(update.map(|update| Found { version: update.version }))
}

/// Downloads what the list announces, checks its signature and the version it was signed for, installs it, and starts the app again.
pub async fn install(app: &AppHandle) -> Result<(), String> {
    let update = app.updater().map_err(|error| error.to_string())?.check().await.map_err(|error| error.to_string())?.ok_or("There is no update.")?;
    update.download_and_install(|_, _| {}, || {}).await.map_err(|error| error.to_string())?;
    app.restart();
}
