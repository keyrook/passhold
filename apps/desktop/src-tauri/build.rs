fn main() {
    // Fixed at build time by scripts/build.mjs: the account's server and the files store (from
    // ../extension/scripts/api.mjs), the only places `account_fetch` sends a request; the account's
    // page, whose links open in the person's browser; the menu bar's mark; and the key updates
    // are checked against, if this build has one.
    // What the command line's door hands an unlock to (src/cli.rs): its code signing requirement on a Mac,
    // its Authenticode signer's name on Windows.
    for name in ["PASSHOLD_API", "PASSHOLD_FILES", "PASSHOLD_ACCOUNT_PAGE", "PASSHOLD_TRAY_ICON", "PASSHOLD_UPDATER_PUBKEY", "PASSHOLD_CLI_REQUIREMENT", "PASSHOLD_CLI_SIGNER"] {
        println!("cargo:rerun-if-env-changed={name}");
    }
    // The window may call these and nothing else of the app's: each needs the permission
    // capabilities/default.json grants, so a command added without one is refused rather than open
    // to the page. The updater's and autostart's own commands are granted to no window.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
        "account_fetch",
        "vault_read",
        "vault_write",
        "vault_forget",
        "provider_sign_in",
        "hello_available",
        "hello_sign",
        "hello_forget",
        "touch_available",
        "touch_make",
        "touch_open",
        "door_answer",
        "window_show",
        "agent_status",
        "agent_configure",
        "known_hosts",
        "cli_forget",
        "probe_config",
        "probe_partial",
        "probe_report",
        "probe_refused",
        "probe_wait",
        "probe_window",
        "probe_lock",
        "probe_update",
        "probe_signal",
        "probe_ack",
        "probe_touch",
        "probe_touch_forge",
    ])))
    .expect("the app's commands and their permissions");
}
