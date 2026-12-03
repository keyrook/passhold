//! The command line's door (docs/security.md, Passhold for desktop, Who
//! may ask): `passhold unlock` asks here first (apps/cli/src/app.ts). The
//! door is `app.sock` in the command line's folder, beside the agent's, or on
//! Windows a pipe for this user alone.
//!
//! Who asks is the system's word. On a Mac and on Windows the app hands
//! Passhold's key only to Passhold's own program, signed by Keyrook — checked
//! here by its code signature or its Authenticode signature before the window
//! is asked anything; the npm package runs inside Node, which runs any script,
//! and is told to use the password. On Linux nothing of a program can be
//! checked, and the window says so in its question.
//!
//! The window's worker decides and answers: the same account, the plan, its
//! owner's yes, and Passhold's key wrapped for the key the terminal sent. This
//! carries the question and the answer, and remembers which unlock file each
//! answer made, to take it away at every lock and at quit (`cli_forget`).

use crate::doors::{self, Caller, Pending};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub const CLI_EVENT: &str = "passhold:cli";
/// A question is a few hundred bytes: anything much longer is not one.
const MAX_QUESTION: usize = 16 * 1024;
/// Its owner has a minute in the window, and Windows Hello after it.
const WAIT: Duration = Duration::from_secs(150);

/// What the official build hands an unlock to, set at build time (scripts/build.mjs): on a Mac, a code
/// signing requirement naming Keyrook's team and the command line's identifier; on Windows, the name its
/// Authenticode certificate is issued to. Unset — as on a Mac until the Apple Developer account exists
/// (D3) — the door hands nothing to any program there.
#[cfg(target_os = "macos")]
const REQUIREMENT: Option<&str> = option_env!("PASSHOLD_CLI_REQUIREMENT");
#[cfg(windows)]
const SIGNER: Option<&str> = option_env!("PASSHOLD_CLI_SIGNER");

/// The unlock files the app made, and the time each was given to end: taken away at every lock.
#[derive(Default)]
pub struct Handed(Mutex<Vec<(PathBuf, i64)>>);

#[cfg(unix)]
fn door() -> Option<PathBuf> {
    doors::cli_home().map(|home| home.join("app.sock"))
}

#[cfg(windows)]
fn pipe_name() -> String {
    format!(r"\\.\pipe\passhold-app-{}", std::env::var("USERNAME").unwrap_or_default())
}

/// Opens the door; a door that cannot open leaves the password to the terminal, as before.
pub fn start(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let _ = serve(app).await;
    });
}

#[cfg(unix)]
async fn serve(app: AppHandle) -> Result<(), String> {
    let path = door().ok_or("No folder for the door.")?;
    let listener = doors::listen(&path)?;
    loop {
        let (stream, _) = listener.accept().await.map_err(|error| error.to_string())?;
        let Some(pid) = doors::same_user(&stream) else { continue };
        let pid = Some(pid).filter(|pid| *pid != 0);
        let checked = check_unix(&stream, pid);
        let caller = doors::caller(pid);
        let app = app.clone();
        tauri::async_runtime::spawn(async move { answer(app, stream, caller, checked).await });
    }
}

#[cfg(windows)]
async fn serve(app: AppHandle) -> Result<(), String> {
    let name = pipe_name();
    let pipe = doors::Pipe::new(&name)?;
    let mut server = pipe.create(true).map_err(|error| error.to_string())?;
    loop {
        server.connect().await.map_err(|error| error.to_string())?;
        let connected = server;
        server = pipe.create(false).map_err(|error| error.to_string())?;
        let pid = doors::pipe_client(&connected);
        let caller = doors::caller(pid);
        let checked = tauri::async_runtime::spawn_blocking(move || check_windows(pid)).await.unwrap_or(Check::Refused("The program could not be checked.".into()));
        let app = app.clone();
        tauri::async_runtime::spawn(async move { answer(app, connected, caller, checked).await });
    }
}

/// What the system says of the program asking.
#[derive(Clone)]
#[allow(dead_code)]
enum Check {
    /// Passhold's own program, by its signature.
    Signed,
    /// Nothing of a program can be checked here (Linux): its owner is told so in the question.
    Unchecked,
    Refused(String),
}

#[cfg(target_os = "linux")]
fn check_unix(_stream: &tokio::net::UnixStream, _pid: Option<u32>) -> Check {
    Check::Unchecked
}

/// On a Mac, by the socket's peer audit token, never a process id a program could have been swapped under.
#[cfg(target_os = "macos")]
fn check_unix(stream: &tokio::net::UnixStream, _pid: Option<u32>) -> Check {
    use std::os::fd::AsRawFd;
    let Some(requirement) = REQUIREMENT else {
        return Check::Refused("This build hands an unlock to no program yet: Passhold's own command line is signed for the Mac once Keyrook's Apple Developer account exists.".into());
    };
    let mut token = [0u32; 8];
    let mut length = std::mem::size_of_val(&token) as libc::socklen_t;
    // SAFETY: the buffer is an audit token's size, and the socket is the connection's own.
    let read = unsafe { libc::getsockopt(stream.as_raw_fd(), libc::SOL_LOCAL, libc::LOCAL_PEERTOKEN, token.as_mut_ptr().cast(), &mut length) };
    if read != 0 {
        return Check::Refused("The system did not say which program is asking.".into());
    }
    match mac::satisfies(&token, requirement) {
        Ok(()) => Check::Signed,
        Err(why) => Check::Refused(why),
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use core_foundation::base::{CFType, TCFType};
    use core_foundation::data::CFData;
    use core_foundation::dictionary::CFDictionary;
    use core_foundation::string::{CFString, CFStringRef};
    use std::ffi::c_void;

    #[link(name = "Security", kind = "framework")]
    extern "C" {
        static kSecGuestAttributeAudit: CFStringRef;
        fn SecCodeCopyGuestWithAttributes(host: *const c_void, attributes: *const c_void, flags: u32, guest: *mut *const c_void) -> i32;
        fn SecRequirementCreateWithString(text: CFStringRef, flags: u32, requirement: *mut *const c_void) -> i32;
        fn SecCodeCheckValidity(code: *const c_void, flags: u32, requirement: *const c_void) -> i32;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(object: *const c_void);
    }

    /// Whether the code running under this audit token is valid and meets the requirement.
    pub fn satisfies(token: &[u32; 8], requirement: &str) -> Result<(), String> {
        let bytes: Vec<u8> = token.iter().flat_map(|word| word.to_ne_bytes()).collect();
        let data = CFData::from_buffer(&bytes);
        // SAFETY: Security's own key, read once; every object made here is released.
        unsafe {
            let key = CFString::wrap_under_get_rule(kSecGuestAttributeAudit);
            let attributes = CFDictionary::<CFString, CFType>::from_CFType_pairs(&[(key, data.as_CFType())]);
            let mut code: *const c_void = std::ptr::null();
            if SecCodeCopyGuestWithAttributes(std::ptr::null(), attributes.as_concrete_TypeRef().cast(), 0, &mut code) != 0 || code.is_null() {
                return Err("The system did not say which program is asking.".into());
            }
            let text = CFString::new(requirement);
            let mut wanted: *const c_void = std::ptr::null();
            if SecRequirementCreateWithString(text.as_concrete_TypeRef(), 0, &mut wanted) != 0 || wanted.is_null() {
                CFRelease(code);
                return Err("This build's requirement for the command line does not read.".into());
            }
            let status = SecCodeCheckValidity(code, 0, wanted);
            CFRelease(wanted);
            CFRelease(code);
            if status == 0 {
                Ok(())
            } else {
                Err("This is not Passhold's own command line, signed by Keyrook: unlock it with the password (passhold unlock --no-app).".into())
            }
        }
    }
}

/// On Windows, by the program's Authenticode signature: valid, from a certificate Windows trusts, issued to
/// the name this build names. The process is held open while its program is checked.
#[cfg(windows)]
fn check_windows(pid: Option<u32>) -> Check {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    let Some(signer) = SIGNER else {
        return Check::Refused("This build hands an unlock to no program yet: Passhold's own command line is not signed for Windows yet.".into());
    };
    let Some(pid) = pid else { return Check::Refused("Windows did not say which program is asking.".into()) };
    // SAFETY: the handle keeps the process, and so its id, from being reused while its program is checked; closed after.
    let held = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) };
    let Ok(held) = held else { return Check::Refused("Windows did not say which program is asking.".into()) };
    let checked = match doors::image(pid) {
        Some(path) => match win::signer_of(&path) {
            Ok(name) if name == signer => Check::Signed,
            Ok(_) | Err(_) => Check::Refused("This is not Passhold's own command line, signed by Keyrook: unlock it with the password (passhold unlock --no-app).".into()),
        },
        None => Check::Refused("Windows did not say which program is asking.".into()),
    };
    // SAFETY: opened above.
    unsafe {
        let _ = CloseHandle(held);
    }
    checked
}

#[cfg(windows)]
mod win {
    use windows::core::{GUID, HSTRING, PCWSTR};
    use windows::Win32::Foundation::{HANDLE, HWND};
    use windows::Win32::Security::Cryptography::{CertGetNameStringW, CERT_NAME_SIMPLE_DISPLAY_TYPE};
    use windows::Win32::Security::WinTrust::{
        WTHelperGetProvSignerFromChain, WTHelperProvDataFromStateData, WinVerifyTrust, WINTRUST_ACTION_GENERIC_VERIFY_V2, WINTRUST_DATA, WINTRUST_FILE_INFO, WTD_CACHE_ONLY_URL_RETRIEVAL, WTD_CHOICE_FILE, WTD_REVOKE_NONE,
        WTD_STATEACTION_CLOSE, WTD_STATEACTION_VERIFY, WTD_UI_NONE,
    };

    /// The name a file's valid Authenticode signature was made under. Revocation is not asked over the
    /// network: the app reaches the account's server and nothing else.
    pub fn signer_of(path: &str) -> Result<String, String> {
        let wide = HSTRING::from(path);
        let mut file = WINTRUST_FILE_INFO { cbStruct: std::mem::size_of::<WINTRUST_FILE_INFO>() as u32, pcwszFilePath: PCWSTR(wide.as_ptr()), hFile: HANDLE::default(), pgKnownSubject: std::ptr::null_mut() };
        let mut data = WINTRUST_DATA {
            cbStruct: std::mem::size_of::<WINTRUST_DATA>() as u32,
            dwUIChoice: WTD_UI_NONE,
            fdwRevocationChecks: WTD_REVOKE_NONE,
            dwUnionChoice: WTD_CHOICE_FILE,
            dwStateAction: WTD_STATEACTION_VERIFY,
            dwProvFlags: WTD_CACHE_ONLY_URL_RETRIEVAL,
            ..Default::default()
        };
        data.Anonymous.pFile = &mut file;
        let mut action: GUID = WINTRUST_ACTION_GENERIC_VERIFY_V2;
        let no_window = HWND(-1isize as *mut std::ffi::c_void);
        // SAFETY: every structure is the size it says, and the state Windows keeps is closed below.
        unsafe {
            let status = WinVerifyTrust(no_window, &mut action, (&mut data as *mut WINTRUST_DATA).cast());
            let named = if status == 0 {
                let provider = WTHelperProvDataFromStateData(data.hWVTStateData);
                let signer = if provider.is_null() { std::ptr::null_mut() } else { WTHelperGetProvSignerFromChain(provider, 0, false, 0) };
                if signer.is_null() || (*signer).csCertChain == 0 || (*signer).pasCertChain.is_null() {
                    Err("No signer.".to_string())
                } else {
                    let certificate = (*(*signer).pasCertChain).pCert;
                    let mut name = [0u16; 512];
                    let length = CertGetNameStringW(certificate, CERT_NAME_SIMPLE_DISPLAY_TYPE, 0, None, Some(&mut name));
                    Ok(String::from_utf16_lossy(&name[..(length as usize).saturating_sub(1)]))
                }
            } else {
                Err(format!("Not signed, or not by a certificate this computer trusts ({status:#x})."))
            };
            data.dwStateAction = WTD_STATEACTION_CLOSE;
            let _ = WinVerifyTrust(no_window, &mut action, (&mut data as *mut WINTRUST_DATA).cast());
            named
        }
    }
}

/// One question from a terminal, and the window's answer to it.
async fn answer<S: AsyncRead + AsyncWrite + Unpin>(app: AppHandle, mut stream: S, caller: Caller, checked: Check) {
    let Ok(Ok(Some(question))) = tokio::time::timeout(Duration::from_secs(10), read(&mut stream)).await else { return };
    let reply = match &checked {
        // Refused before its owner is asked anything: a program not Passhold's is no question to put to them.
        Check::Refused(why) => json!({ "v": 1, "refused": "notSigned", "say": why }),
        Check::Signed | Check::Unchecked => {
            let payload = json!({ "ask": question, "caller": caller, "checked": matches!(checked, Check::Signed) });
            let answered = Pending::ask(&app, CLI_EVENT, payload, WAIT).await;
            answered.unwrap_or_else(|| json!({ "v": 1, "refused": "refused", "say": "Passhold did not answer in time." }))
        }
    };
    // The unlock file this answer will make, kept to take away at the next lock.
    if let (Some(expires), Some(session)) = (reply.pointer("/unlocked/expiresAt").and_then(Value::as_i64), question.get("session").and_then(Value::as_str)) {
        let path = PathBuf::from(session);
        if path.file_name().and_then(|name| name.to_str()) == Some("session.json") {
            app.state::<Handed>().0.lock().unwrap().push((path, expires));
        }
    }
    let body = serde_json::to_vec(&reply).unwrap_or_default();
    let mut framed = (body.len() as u32).to_be_bytes().to_vec();
    framed.extend_from_slice(&body);
    let _ = stream.write_all(&framed).await;
    let _ = stream.shutdown().await;
}

async fn read<S: AsyncRead + Unpin>(stream: &mut S) -> std::io::Result<Option<Value>> {
    let mut length = [0u8; 4];
    stream.read_exact(&mut length).await?;
    let length = u32::from_be_bytes(length) as usize;
    if length > MAX_QUESTION {
        return Ok(None);
    }
    let mut body = vec![0u8; length];
    stream.read_exact(&mut body).await?;
    Ok(serde_json::from_slice::<Value>(&body).ok().filter(Value::is_object))
}

/// The door's socket, taken away at quit: a terminal finds no door then, and asks for the password.
pub fn stop() {
    #[cfg(unix)]
    if let Some(path) = door() {
        let _ = std::fs::remove_file(path);
    }
}

/// Every unlock the app handed, taken away: the file is removed only if it is still the one that answer
/// made, by the time it was given to end. Run at every lock, sign out and quit.
#[tauri::command]
pub fn cli_forget(app: AppHandle) {
    forget(&app);
}

pub fn forget(app: &AppHandle) {
    let handed: Vec<(PathBuf, i64)> = std::mem::take(&mut *app.state::<Handed>().0.lock().unwrap());
    for (path, expires) in handed {
        let Ok(text) = std::fs::read_to_string(&path) else { continue };
        let still = serde_json::from_str::<Value>(&text).ok().and_then(|kept| kept.get("expiresAt").and_then(Value::as_i64)) == Some(expires);
        if still {
            let _ = std::fs::remove_file(&path);
        }
    }
}
