//! The SSH agent's door, answered in the background
//! (docs/security.md, Passhold for desktop). It listens where `passhold ssh-agent` listens — the socket in
//! the command line's folder, or on Windows the pipe OpenSSH looks for — so one
//! `IdentityAgent` line serves both, and never over an agent already there.
//!
//! This keeps the socket and nothing else: each whole message goes to the
//! window, named by who the system says is asking, and the window's answer
//! comes back as it is. What a message means, which keys are listed, whether
//! to ask and what to sign are the worker's, with the code the command line's
//! agent runs too (packages/core/src/sshagent.ts). Locked, the window answers
//! nothing; and the private keys never leave the worker that holds the vault.

use crate::doors::{self, Caller, Pending};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Serialize;
use serde_json::json;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub const AGENT_EVENT: &str = "passhold:agent";
pub const AGENT_CLOSED: &str = "passhold:agent-closed";
/// OpenSSH's own ceiling on a message: anything longer is not one of theirs.
const MAX_MESSAGE: usize = 256 * 1024;
const FAILURE: [u8; 1] = [5];
/// A question to sign waits on its owner, a minute, and on Windows Hello after it.
const SIGN_WAIT: Duration = Duration::from_secs(150);
/// Anything else the worker answers at once.
const WAIT: Duration = Duration::from_secs(20);

/// The pipe Windows' OpenSSH looks for when SSH_AUTH_SOCK is not set: `passhold ssh-agent`'s too.
#[cfg(windows)]
pub const WINDOWS_PIPE: &str = r"\\.\pipe\openssh-ssh-agent";

/// Where the agent listens, and whether it does.
#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub at: String,
    pub listening: bool,
    pub error: Option<String>,
    /// Whether `~/.ssh/config` names this agent for every ssh. Windows' ssh looks for the pipe without it.
    pub configured: bool,
    pub needs_config: bool,
}

pub struct Agent {
    status: Mutex<Status>,
    stop: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    connections: AtomicU64,
}

impl Default for Agent {
    fn default() -> Self {
        Agent { status: Mutex::new(Status::default()), stop: Mutex::new(None), connections: AtomicU64::new(0) }
    }
}

/// The socket's path, beside the command line's own files.
#[cfg(unix)]
pub fn socket() -> Option<PathBuf> {
    doors::cli_home().map(|home| home.join("agent.sock"))
}

fn at() -> String {
    #[cfg(unix)]
    {
        socket().map(|path| path.display().to_string()).unwrap_or_default()
    }
    #[cfg(windows)]
    {
        WINDOWS_PIPE.to_string()
    }
}

fn set(app: &AppHandle, listening: bool, error: Option<String>) {
    let agent = app.state::<Agent>();
    let mut status = agent.status.lock().unwrap();
    status.at = at();
    status.listening = listening;
    status.error = error;
}

/// Starts listening; said in the window's agent panel if it cannot.
pub fn start(app: AppHandle) {
    let agent = app.state::<Agent>();
    let mut running = agent.stop.lock().unwrap();
    if running.is_some() {
        return;
    }
    let handle = app.clone();
    *running = Some(tauri::async_runtime::spawn(async move {
        if let Err(error) = serve(handle.clone()).await {
            set(&handle, false, Some(error));
        }
    }));
}

/// Stops listening and takes the socket away: the command line's own agent may listen there then.
pub fn stop(app: &AppHandle) {
    let agent = app.state::<Agent>();
    if let Some(task) = agent.stop.lock().unwrap().take() {
        task.abort();
    }
    #[cfg(unix)]
    if agent.status.lock().unwrap().listening {
        if let Some(path) = socket() {
            let _ = std::fs::remove_file(path);
        }
    }
    set(app, false, None);
}

#[cfg(unix)]
async fn serve(app: AppHandle) -> Result<(), String> {
    let path = socket().ok_or("No folder for the agent's socket.")?;
    let listener = doors::listen(&path)?;
    set(&app, true, None);
    loop {
        let (stream, _) = listener.accept().await.map_err(|error| error.to_string())?;
        // Another user's program never reaches a socket in a folder only its owner reads; refused here even so.
        let Some(pid) = doors::same_user(&stream) else { continue };
        let caller = doors::caller(Some(pid).filter(|pid| *pid != 0));
        let app = app.clone();
        tauri::async_runtime::spawn(async move { connection(app, stream, caller).await });
    }
}

#[cfg(windows)]
async fn serve(app: AppHandle) -> Result<(), String> {
    let pipe = doors::Pipe::new(WINDOWS_PIPE)?;
    // The first instance, or none: a pipe of this name someone made first — Windows' own OpenSSH agent — is left to it.
    let mut server = pipe.create(true).map_err(|error| format!("Another agent holds {WINDOWS_PIPE}, most likely Windows' OpenSSH Authentication Agent service ({error})."))?;
    set(&app, true, None);
    loop {
        server.connect().await.map_err(|error| error.to_string())?;
        let connected = server;
        server = pipe.create(false).map_err(|error| error.to_string())?;
        let caller = doors::caller(doors::pipe_client(&connected));
        let app = app.clone();
        tauri::async_runtime::spawn(async move { connection(app, connected, caller).await });
    }
}

/// One connection: each message in turn to the window, its answer back, until the program hangs up.
async fn connection<S: AsyncRead + AsyncWrite + Unpin>(app: AppHandle, mut stream: S, caller: Caller) {
    let id = app.state::<Agent>().connections.fetch_add(1, Ordering::SeqCst) + 1;
    loop {
        let mut length = [0u8; 4];
        if stream.read_exact(&mut length).await.is_err() {
            break;
        }
        let length = u32::from_be_bytes(length) as usize;
        if length > MAX_MESSAGE {
            break;
        }
        let mut message = vec![0u8; length];
        if stream.read_exact(&mut message).await.is_err() {
            break;
        }
        let wait = if message.first() == Some(&13) { SIGN_WAIT } else { WAIT };
        let payload = json!({ "connection": id, "message": STANDARD.encode(&message), "caller": caller });
        let answer = Pending::ask(&app, AGENT_EVENT, payload, wait).await;
        let reply = answer.and_then(|answer| answer.as_str().and_then(|text| STANDARD.decode(text).ok())).filter(|reply| !reply.is_empty() && reply.len() <= MAX_MESSAGE).unwrap_or_else(|| FAILURE.to_vec());
        let mut framed = (reply.len() as u32).to_be_bytes().to_vec();
        framed.extend_from_slice(&reply);
        if stream.write_all(&framed).await.is_err() {
            break;
        }
    }
    // What OpenSSH bound this connection to is forgotten with it.
    let _ = app.emit_to("main", AGENT_CLOSED, id);
}

// --- ~/.ssh: the line that points every ssh here, and the names of hosts ----------------------

const MARK: &str = "# Added by Passhold: every ssh asks Passhold's SSH agent. Delete this line and the next to stop.";

fn ssh_folder() -> Option<PathBuf> {
    doors::home_dir().map(|home| home.join(".ssh"))
}

fn line() -> String {
    format!("IdentityAgent \"{}\"", at())
}

fn configured() -> bool {
    ssh_folder().and_then(|folder| std::fs::read_to_string(folder.join("config")).ok()).map(|text| text.lines().any(|found| found.trim() == line())).unwrap_or(false)
}

/// Where the agent listens, whether it does, and whether `~/.ssh/config` names it.
#[tauri::command]
pub fn agent_status(app: AppHandle) -> Status {
    let mut status = app.state::<Agent>().status.lock().unwrap().clone();
    status.at = at();
    status.needs_config = cfg!(unix);
    status.configured = cfg!(windows) || configured();
    status
}

/// Writes the line that points every ssh at this agent, first in `~/.ssh/config` so it is the one ssh takes,
/// or takes it away: only ever on its owner's click in the window.
#[tauri::command]
pub fn agent_configure(app: AppHandle, on: bool) -> Result<Status, String> {
    if cfg!(windows) {
        return Ok(agent_status(app));
    }
    let folder = ssh_folder().ok_or("No home folder.")?;
    let file = folder.join("config");
    let text = std::fs::read_to_string(&file).unwrap_or_default();
    let kept: Vec<&str> = {
        // Ours, wherever it is: the mark and the line after it.
        let lines: Vec<&str> = text.lines().collect();
        let mut kept = Vec::new();
        let mut skip = false;
        for found in lines {
            if found.trim() == MARK {
                skip = true;
                continue;
            }
            if skip {
                skip = false;
                if found.trim_start().starts_with("IdentityAgent") {
                    continue;
                }
            }
            kept.push(found);
        }
        kept
    };
    let mut out = String::new();
    if on {
        // Before any Host: an option there holds for every host, and the first value ssh reads is the one it uses.
        out.push_str(&format!("{MARK}\n{}\n\n", line()));
    }
    let rest = kept.join("\n");
    out.push_str(rest.trim_start_matches('\n'));
    if !out.is_empty() && !out.ends_with('\n') {
        out.push('\n');
    }
    std::fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o700));
    }
    let next = folder.join("config.passhold-new");
    std::fs::write(&next, out).map_err(|error| error.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&next, std::fs::Permissions::from_mode(0o600)).map_err(|error| error.to_string())?;
    }
    std::fs::rename(&next, &file).map_err(|error| error.to_string())?;
    Ok(agent_status(app))
}

/// The SSH agent on or off, as its owner chose in the tray: off, the socket is free for the command line's.
pub fn turn(app: &AppHandle, on: bool) {
    if on {
        start(app.clone());
    } else {
        stop(app);
    }
}

/// Hosts' names, from `~/.ssh/known_hosts`, for keys a forwarded request was bound to: none for a key it
/// lists only hashed, or not at all, which the question then names by its fingerprint.
#[tauri::command]
pub fn known_hosts(keys: Vec<String>) -> Vec<Option<String>> {
    let text = ssh_folder().and_then(|folder| std::fs::read_to_string(folder.join("known_hosts")).ok()).unwrap_or_default();
    keys.iter().map(|key| host_of(&text, key)).collect()
}

fn host_of(text: &str, key: &str) -> Option<String> {
    for found in text.lines() {
        let mut parts = found.split_whitespace();
        let Some(mut hosts) = parts.next() else { continue };
        if hosts.starts_with('@') {
            if hosts == "@revoked" {
                continue;
            }
            let Some(next) = parts.next() else { continue };
            hosts = next;
        }
        let (_, blob) = (parts.next(), parts.next());
        if blob != Some(key) || hosts.starts_with("|1|") {
            continue;
        }
        let first = hosts.split(',').next().unwrap_or(hosts);
        // `[host]:port`, as known_hosts writes a host on another port.
        let named = first.trim_start_matches('[').split("]:").next().unwrap_or(first);
        if !named.is_empty() && named.len() <= 255 && named.bytes().all(|byte| byte.is_ascii_alphanumeric() || b".-_:".contains(&byte)) {
            return Some(named.to_string());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_a_host_by_its_key_only_where_known_hosts_says_it_plainly() {
        let text = "\n# a comment\ngithub.com,140.82.112.3 ssh-ed25519 AAAAgithub\n|1|c2FsdA==|aGFzaA== ssh-ed25519 AAAAhashed\n[git.example.test]:2222 ecdsa-sha2-nistp256 AAAAport\n@revoked evil.test ssh-ed25519 AAAArevoked\n@cert-authority *.corp.test ssh-ed25519 AAAAca\nweird$name ssh-ed25519 AAAAweird\n";
        assert_eq!(host_of(text, "AAAAgithub").as_deref(), Some("github.com"));
        assert_eq!(host_of(text, "AAAAhashed"), None);
        assert_eq!(host_of(text, "AAAAport").as_deref(), Some("git.example.test"));
        assert_eq!(host_of(text, "AAAArevoked"), None);
        assert_eq!(host_of(text, "AAAAweird"), None);
        assert_eq!(host_of(text, "AAAAnone"), None);
    }
}
