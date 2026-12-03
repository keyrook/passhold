//! The app's doors for other programs on this computer (docs/security.md,
//! Passhold for desktop, Who may ask): the SSH agent's (agent.rs) and the command
//! line's (cli.rs). What they share is here: where each listens, who is asking
//! by the system's word — never by what a request says — and how a question
//! goes to the window and its answer comes back. Rust decides nothing of the
//! vault's: the window's worker answers, and this carries the bytes.

use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::oneshot;

/// The command line's folder, named as it names it (apps/cli/src/store.ts, `homeOf`): `PASSHOLD_HOME`,
/// else `$XDG_CONFIG_HOME/passhold`, else `~/.config/passhold`. The doors are in it, so a terminal finds
/// them where it keeps its own files, and one `IdentityAgent` line serves the app's agent and its own.
pub fn cli_home() -> Option<PathBuf> {
    let set = |name: &str| std::env::var_os(name).filter(|value| !value.is_empty()).map(PathBuf::from);
    if let Some(home) = set("PASSHOLD_HOME") {
        return Some(home);
    }
    if let Some(config) = set("XDG_CONFIG_HOME") {
        return Some(config.join("passhold"));
    }
    home_dir().map(|home| home.join(".config").join("passhold"))
}

/// The person's own folder, as Node names it for the command line: `HOME`, or `USERPROFILE` on Windows.
pub fn home_dir() -> Option<PathBuf> {
    let name = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    std::env::var_os(name).filter(|value| !value.is_empty()).map(PathBuf::from)
}

/// Who is asking, by the system's word.
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Caller {
    /// The program, by name: `ssh`, or the program that started it (`git`).
    pub program: String,
    /// The app it runs in, where the system can tell: `Terminal`, `Visual Studio Code`.
    pub from: Option<String>,
    /// Where the program asking is on disk.
    pub path: Option<String>,
    pub pid: Option<u32>,
}

/// Shells and the like, which start a program and are not what asks.
const SHELLS: &[&str] = &["sh", "bash", "zsh", "fish", "dash", "ksh", "tcsh", "csh", "nu", "pwsh", "powershell", "cmd", "login", "sudo", "su", "doas", "env", "script", "xonsh", "elvish", "busybox"];
/// What every program runs under: never the app it was started from.
const ROOTS: &[&str] = &["launchd", "systemd", "init", "kthreadd", "explorer", "services", "wininit", "winlogon", "svchost", "smss", "csrss", "system", "sshd"];

/// A program's name from its path: the file's, without `.exe`.
fn bare(path: &str) -> String {
    let file = path.rsplit(['/', '\\']).next().unwrap_or(path);
    let lower = file.to_ascii_lowercase();
    if lower.ends_with(".exe") {
        file[..file.len() - 4].to_string()
    } else {
        file.to_string()
    }
}

/// The name of the app bundle a path is in, on a Mac: `/Applications/Visual Studio Code.app/…` is "Visual Studio Code".
fn bundle(path: &str) -> Option<String> {
    path.split('/').find(|part| part.ends_with(".app") && part.len() > 4).map(|part| part[..part.len() - 4].to_string())
}

/// Names the asker from its line of parents, the asker first: the program, and the app it was started from.
/// `ssh` started by another program is named by that program (`git`), as a person thinks of it.
pub fn named(chain: &[String], mac: bool) -> (String, Option<String>) {
    let names: Vec<String> = chain.iter().map(|path| bare(path)).collect();
    let Some(first) = names.first() else { return ("an unknown program".into(), None) };
    let is = |name: &str, list: &[&str]| list.contains(&name.to_ascii_lowercase().as_str());
    let mut program = first.clone();
    if first.eq_ignore_ascii_case("ssh") {
        if let Some(parent) = names.get(1) {
            if !is(parent, SHELLS) && !is(parent, ROOTS) {
                program = parent.clone();
            }
        }
    }
    let from = if mac {
        // The outermost app bundle: a helper inside one is that app's.
        chain.iter().rev().find_map(|path| bundle(path))
    } else {
        names.iter().rev().find(|name| !is(name, ROOTS)).cloned()
    };
    let from = from.filter(|from| !from.eq_ignore_ascii_case(&program) && !is(from, SHELLS));
    (program, from)
}

/// The asker and its parents' paths, the asker first, as far as the system says.
pub fn chain(pid: u32) -> Vec<String> {
    let mut out = Vec::new();
    let mut at = pid;
    for _ in 0..16 {
        if at == 0 {
            break;
        }
        let Some((path, parent)) = process(at) else { break };
        out.push(path);
        if parent == at || at == 1 {
            break;
        }
        at = parent;
    }
    out
}

/// Who asks, from the process the system says is at the other end.
pub fn caller(pid: Option<u32>) -> Caller {
    let Some(pid) = pid else { return Caller { program: "an unknown program".into(), ..Default::default() } };
    let line = chain(pid);
    let (program, from) = named(&line, cfg!(target_os = "macos"));
    Caller { program, from, path: line.first().cloned(), pid: Some(pid) }
}

#[cfg(target_os = "macos")]
fn process(pid: u32) -> Option<(String, u32)> {
    let mut buffer = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    // SAFETY: the buffer is as long as said; the kernel writes at most that.
    let length = unsafe { libc::proc_pidpath(pid as libc::c_int, buffer.as_mut_ptr().cast(), buffer.len() as u32) };
    if length <= 0 {
        return None;
    }
    let path = String::from_utf8_lossy(&buffer[..length as usize]).to_string();
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    // SAFETY: `info` is a proc_bsdinfo, and its size is passed.
    let read = unsafe { libc::proc_pidinfo(pid as libc::c_int, libc::PROC_PIDTBSDINFO, 0, (&mut info as *mut libc::proc_bsdinfo).cast(), size) };
    Some((path, if read == size { info.pbi_ppid } else { 0 }))
}

#[cfg(target_os = "linux")]
fn process(pid: u32) -> Option<(String, u32)> {
    let path = std::fs::read_link(format!("/proc/{pid}/exe"))
        .map(|path| path.display().to_string())
        .or_else(|_| std::fs::read_to_string(format!("/proc/{pid}/comm")).map(|name| name.trim().to_string()))
        .ok()?;
    // The parent is the fourth field, after the name in parentheses, which may itself hold spaces or parentheses.
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let after = stat.rsplit_once(')')?.1;
    let parent = after.split_whitespace().nth(1)?.parse().ok()?;
    Some((path, parent))
}

#[cfg(windows)]
fn process(pid: u32) -> Option<(String, u32)> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
    // SAFETY: a snapshot of the system's processes, walked entry by entry, then closed.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).ok()?;
        let mut entry = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        let mut found = None;
        if Process32FirstW(snapshot, &mut entry).is_ok() {
            loop {
                if entry.th32ProcessID == pid {
                    let end = entry.szExeFile.iter().position(|&unit| unit == 0).unwrap_or(entry.szExeFile.len());
                    let name = String::from_utf16_lossy(&entry.szExeFile[..end]);
                    found = Some((image(pid).unwrap_or(name), entry.th32ParentProcessID));
                    break;
                }
                if Process32NextW(snapshot, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snapshot);
        found
    }
}

/// A process's program on disk, as Windows names it.
#[cfg(windows)]
pub fn image(pid: u32) -> Option<String> {
    use windows::core::PWSTR;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION};
    // SAFETY: the buffer is as long as said; the handle is closed.
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buffer = [0u16; 1024];
        let mut size = buffer.len() as u32;
        let done = QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, PWSTR(buffer.as_mut_ptr()), &mut size);
        let _ = CloseHandle(process);
        done.ok()?;
        Some(String::from_utf16_lossy(&buffer[..size as usize]))
    }
}

/// Listens at a socket for its owner alone: in a folder only they reach, the socket `600`, never over
/// another's. A socket something still answers at is someone's — the command line's own agent, or
/// another Passhold — and is left to it; one nothing answers at was left by a program that stopped.
#[cfg(unix)]
pub fn listen(path: &Path) -> Result<tokio::net::UnixListener, String> {
    use std::os::unix::fs::{FileTypeExt, PermissionsExt};
    let folder = path.parent().ok_or("No folder for the socket.")?;
    std::fs::create_dir_all(folder).map_err(|error| error.to_string())?;
    std::fs::set_permissions(folder, std::fs::Permissions::from_mode(0o700)).map_err(|error| error.to_string())?;
    if let Ok(found) = std::fs::symlink_metadata(path) {
        if !found.file_type().is_socket() {
            return Err(format!("Something that is not a socket is at {}.", path.display()));
        }
        if std::os::unix::net::UnixStream::connect(path).is_ok() {
            return Err(format!("Another agent already listens at {}: the command line's own, or another Passhold.", path.display()));
        }
        std::fs::remove_file(path).map_err(|error| error.to_string())?;
    }
    // A Unix socket's path is short: past it, the system would cut it, and ssh would look elsewhere.
    if path.as_os_str().len() > if cfg!(target_os = "macos") { 103 } else { 107 } {
        return Err(format!("The socket's path is too long for a socket: {}.", path.display()));
    }
    let listener = tokio::net::UnixListener::bind(path).map_err(|error| error.to_string())?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).map_err(|error| error.to_string())?;
    Ok(listener)
}

/// Whether the program at the other end runs as this app's own user: the socket is `600` in a `700`
/// folder, and this holds it even so.
#[cfg(unix)]
pub fn same_user(stream: &tokio::net::UnixStream) -> Option<u32> {
    let peer = stream.peer_cred().ok()?;
    // SAFETY: geteuid has no failure.
    if peer.uid() != unsafe { libc::geteuid() } {
        return None;
    }
    Some(peer.pid().map(|pid| pid as u32).unwrap_or(0))
}

/// A named pipe for this user alone: its access list names only them, other computers are refused, and
/// it is made as the first instance — a pipe of that name someone else made first is refused, never used.
#[cfg(windows)]
pub struct Pipe {
    name: String,
    security: windows::Win32::Security::SECURITY_ATTRIBUTES,
}

// The security descriptor is made once and lives as long as the app: nothing changes it.
#[cfg(windows)]
unsafe impl Send for Pipe {}
#[cfg(windows)]
unsafe impl Sync for Pipe {}

#[cfg(windows)]
impl Pipe {
    pub fn new(name: &str) -> Result<Self, String> {
        use windows::core::{HSTRING, PWSTR};
        use windows::Win32::Foundation::{CloseHandle, HANDLE, HLOCAL, LocalFree};
        use windows::Win32::Security::Authorization::{ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1};
        use windows::Win32::Security::{GetTokenInformation, TokenUser, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER};
        use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
        let said = |error: windows::core::Error| error.message().to_string();
        // SAFETY: the token is read into a buffer of the size Windows asks for, and closed; the SID's text is freed.
        unsafe {
            let mut token = HANDLE::default();
            OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).map_err(said)?;
            let mut size = 0u32;
            let _ = GetTokenInformation(token, TokenUser, None, 0, &mut size);
            let mut buffer = vec![0u8; size as usize];
            let read = GetTokenInformation(token, TokenUser, Some(buffer.as_mut_ptr().cast()), size, &mut size);
            let _ = CloseHandle(token);
            read.map_err(said)?;
            let user = &*(buffer.as_ptr() as *const TOKEN_USER);
            let mut text = PWSTR::null();
            ConvertSidToStringSidW(user.User.Sid, &mut text).map_err(said)?;
            let sid = text.to_string().map_err(|error| error.to_string())?;
            let _ = LocalFree(Some(HLOCAL(text.0.cast())));
            // Generic all for this user, and nobody else: not administrators, not the system.
            let mut descriptor = PSECURITY_DESCRIPTOR::default();
            ConvertStringSecurityDescriptorToSecurityDescriptorW(&HSTRING::from(format!("D:P(A;;GA;;;{sid})")), SDDL_REVISION_1, &mut descriptor, None).map_err(said)?;
            let security = SECURITY_ATTRIBUTES { nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32, lpSecurityDescriptor: descriptor.0, bInheritHandle: false.into() };
            Ok(Pipe { name: name.to_string(), security })
        }
    }

    pub fn create(&self, first: bool) -> std::io::Result<tokio::net::windows::named_pipe::NamedPipeServer> {
        let mut security = self.security;
        // SAFETY: the attributes point at a descriptor made in `new`, which lives as long as this.
        unsafe {
            tokio::net::windows::named_pipe::ServerOptions::new()
                .first_pipe_instance(first)
                .reject_remote_clients(true)
                .create_with_security_attributes_raw(&self.name, (&mut security as *mut windows::Win32::Security::SECURITY_ATTRIBUTES).cast())
        }
    }
}

/// The process at the other end of a pipe, by Windows' word.
#[cfg(windows)]
pub fn pipe_client(pipe: &tokio::net::windows::named_pipe::NamedPipeServer) -> Option<u32> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::Pipes::GetNamedPipeClientProcessId;
    let mut pid = 0u32;
    // SAFETY: the handle is the pipe's own, open while this runs.
    unsafe { GetNamedPipeClientProcessId(HANDLE(pipe.as_raw_handle()), &mut pid).ok()? };
    Some(pid)
}

/// Questions waiting on the window, by number: each door asks, and `door_answer` answers.
#[derive(Default)]
pub struct Pending {
    next: AtomicU64,
    waiting: Mutex<HashMap<u64, oneshot::Sender<Value>>>,
}

impl Pending {
    /// Hands the window a question under `event`, with its number in `request`, and waits for its answer: none in
    /// `wait`, or a window that is gone, is no answer.
    pub async fn ask(app: &AppHandle, event: &str, mut payload: Value, wait: Duration) -> Option<Value> {
        let pending = app.state::<Pending>();
        let id = pending.next.fetch_add(1, Ordering::SeqCst) + 1;
        let (send, receive) = oneshot::channel();
        pending.waiting.lock().unwrap().insert(id, send);
        payload["request"] = Value::from(id);
        if app.emit_to("main", event, payload).is_err() {
            pending.waiting.lock().unwrap().remove(&id);
            return None;
        }
        let answer = tokio::time::timeout(wait, receive).await.ok().and_then(|answer| answer.ok());
        pending.waiting.lock().unwrap().remove(&id);
        answer
    }
}

/// The window's answer to a door's question.
#[tauri::command]
pub fn door_answer(app: AppHandle, request: u64, answer: Value) {
    if let Some(send) = app.state::<Pending>().waiting.lock().unwrap().remove(&request) {
        let _ = send.send(answer);
    }
}

/// The window, shown and in front: a program asks something its owner must answer.
#[tauri::command]
pub fn window_show(app: AppHandle) {
    crate::show(&app);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_the_program_and_the_app_it_was_started_from() {
        let mac = |chain: &[&str]| named(&chain.iter().map(|path| path.to_string()).collect::<Vec<_>>(), true);
        let other = |chain: &[&str]| named(&chain.iter().map(|path| path.to_string()).collect::<Vec<_>>(), false);
        assert_eq!(
            mac(&["/usr/bin/ssh", "/opt/homebrew/bin/git", "/bin/zsh", "/usr/bin/login", "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal", "/sbin/launchd"]),
            ("git".into(), Some("Terminal".into()))
        );
        // ssh typed at a shell is ssh.
        assert_eq!(mac(&["/usr/bin/ssh", "/bin/zsh", "/Applications/iTerm.app/Contents/MacOS/iTerm2", "/sbin/launchd"]), ("ssh".into(), Some("iTerm".into())));
        // A helper inside an app is that app's.
        assert_eq!(
            mac(&["/usr/bin/ssh", "/usr/bin/git", "/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin)", "/Applications/Visual Studio Code.app/Contents/MacOS/Electron", "/sbin/launchd"]),
            ("git".into(), Some("Visual Studio Code".into()))
        );
        assert_eq!(other(&["/usr/bin/ssh", "/usr/bin/git", "/usr/bin/bash", "/usr/libexec/gnome-terminal-server", "/usr/lib/systemd/systemd", "/sbin/init"]), ("git".into(), Some("gnome-terminal-server".into())));
        assert_eq!(other(&["C:\\Windows\\System32\\OpenSSH\\ssh.exe", "C:\\Program Files\\Git\\cmd\\git.exe", "C:\\Program Files\\WindowsApps\\WindowsTerminal.exe", "C:\\Windows\\explorer.exe"]), ("git".into(), Some("WindowsTerminal".into())));
        // Nothing above it but the system: no app named.
        assert_eq!(other(&["/usr/bin/node", "/sbin/init"]), ("node".into(), None));
        assert_eq!(other(&[]), ("an unknown program".into(), None));
    }

    #[test]
    fn finds_the_command_lines_folder_as_it_does() {
        // Only the rule's order is checked here: the environment is the test's whole process's.
        assert!(cli_home().map(|home| home.ends_with("passhold") || std::env::var_os("PASSHOLD_HOME").is_some()).unwrap_or(true));
    }
}
