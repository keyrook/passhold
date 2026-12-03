//! The person's own browser: where a link of Keyrook's opens, and where a
//! sign-in with Google or GitHub happens, as the command line does it
//! (../../cli/src/browser.ts): the app opens the account's server's start
//! address there and listens on this computer alone for the answer. Never in
//! a window of the app's own, which would see what is typed at Google
//! (RFC 8252, 8.12).
//!
//! The answer is in the address's fragment, which a browser sends to no
//! server, this one included: the page served at `/oauth` reads its own
//! fragment and posts it back here. Only an answer carrying the state the
//! window asked for is taken: any program on this computer can reach the
//! port, and one with another state ends nothing. What it would catch is a
//! ticket worth nothing without the verifier, which never leaves the window.

use serde::Serialize;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::{Duration, Instant};

const API: &str = env!("PASSHOLD_API");
/// The account's page, as the window's links name it (`__KEYROOK_ACCOUNT_PAGE__`).
const ACCOUNT_PAGE: &str = env!("PASSHOLD_ACCOUNT_PAGE");
/// How the server knows this app among those a sign-in may go back to: each is on its list by this id.
pub const APP_ID: &str = "com.keyrook.passhold.desktop";
/// A sign-in nobody finishes ends: the server's ticket lasts minutes too.
const WAIT: Duration = Duration::from_secs(300);

/// Keyrook's own addresses, which open in the person's browser: nothing else is opened from the window.
pub fn keyrooks(url: &tauri::Url) -> bool {
    if url.scheme() == "https" && matches!(url.host_str(), Some("keyrook.com" | "www.keyrook.com" | "account.keyrook.com")) {
        return true;
    }
    // The account's page that goes with this build's server: the kit's in a test build.
    tauri::Url::parse(ACCOUNT_PAGE).map(|page| page.origin() == url.origin()).unwrap_or(false)
}

/// Opens an address in the system's browser. A build with D0's checks writes it down instead, for the checks to play the browser.
pub fn open(url: &str) -> bool {
    #[cfg(feature = "probe")]
    if let Some(log) = std::env::var_os("PASSHOLD_PROBE_BROWSER") {
        let log = std::path::PathBuf::from(log);
        if let Some(folder) = log.parent() {
            let _ = std::fs::create_dir_all(folder);
        }
        let line = format!("{url}\n");
        return std::fs::OpenOptions::new().create(true).append(true).open(log).and_then(|mut file| file.write_all(line.as_bytes())).is_ok();
    }
    let started = if cfg!(target_os = "macos") {
        std::process::Command::new("open").arg(url).spawn()
    } else if cfg!(windows) {
        std::process::Command::new("rundll32").args(["url.dll,FileProtocolHandler", url]).spawn()
    } else {
        std::process::Command::new("xdg-open").arg(url).spawn()
    };
    started.is_ok()
}

#[derive(Serialize)]
pub struct Answer {
    state: String,
    ticket: Option<String>,
    error: Option<String>,
}

const PAGE: &str = r#"<!doctype html>
<meta charset="utf-8">
<title>Passhold</title>
<body style="font: 16px system-ui; margin: 3rem auto; max-width: 28rem; text-align: center">
<p id="say">Finishing the sign-in…</p>
<script>
  fetch('/oauth/answer', { method: 'POST', body: location.hash.slice(1) })
    .then(function (answer) { document.getElementById('say').textContent = answer.ok ? 'Signed in. You can close this tab and go back to Passhold.' : 'This sign-in was not taken. Go back to Passhold and try again.'; })
    .catch(function () { document.getElementById('say').textContent = 'Passhold is no longer waiting. Go back to it and try again.'; });
  history.replaceState(null, '', '/oauth');
</script>"#;

fn word(text: &str) -> bool {
    (16..=256).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn reply(stream: &mut TcpStream, status: &str, kind: &str, body: &str) {
    let head = format!("HTTP/1.1 {status}\r\ncontent-type: {kind}\r\ncache-control: no-store\r\nreferrer-policy: no-referrer\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", body.len());
    let _ = stream.write_all(head.as_bytes()).and_then(|_| stream.write_all(body.as_bytes()));
}

/// One request off a connection: its method, path and body, read within a few seconds and a few kilobytes.
fn request(stream: &mut TcpStream) -> Option<(String, String, String)> {
    stream.set_read_timeout(Some(Duration::from_secs(5))).ok()?;
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 2048];
    loop {
        let read = stream.read(&mut chunk).ok()?;
        if read == 0 {
            break;
        }
        buffer.extend_from_slice(&chunk[..read]);
        if buffer.len() > 16 * 1024 {
            return None;
        }
        let text = String::from_utf8_lossy(&buffer);
        if let Some(end) = text.find("\r\n\r\n") {
            let length = text[..end]
                .lines()
                .find_map(|line| line.to_ascii_lowercase().strip_prefix("content-length:").map(|value| value.trim().parse::<usize>().unwrap_or(0)))
                .unwrap_or(0);
            if buffer.len() >= end + 4 + length {
                break;
            }
        }
    }
    let text = String::from_utf8_lossy(&buffer).to_string();
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    let mut first = head.lines().next()?.split(' ');
    let method = first.next()?.to_string();
    let path = first.next()?.split('?').next()?.to_string();
    Some((method, path, body.to_string()))
}

fn param(fragment: &str, name: &str) -> Option<String> {
    fragment.split('&').find_map(|pair| pair.split_once('=').filter(|(key, _)| *key == name).map(|(_, value)| value.replace('+', " ")))
}

/// Google or GitHub in the person's browser, for the sign-in this state names; the ticket and state come back for the window to check and spend.
#[tauri::command]
pub async fn provider_sign_in(provider: String, challenge: String, state: String) -> Result<Answer, String> {
    if provider != "google" && provider != "github" {
        return Err("Not a way to sign in.".into());
    }
    if !word(&challenge) || !word(&state) {
        return Err("Not a sign-in this app started.".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let listener = TcpListener::bind("127.0.0.1:0").map_err(|error| error.to_string())?;
        let port = listener.local_addr().map_err(|error| error.to_string())?.port();
        listener.set_nonblocking(true).map_err(|error| error.to_string())?;
        let start = format!("{API}/oauth/{provider}/start?return=app&app={APP_ID}&port={port}&challenge={challenge}&state={state}");
        if !open(&start) {
            return Err("The browser could not be opened.".to_string());
        }
        let until = Instant::now() + WAIT;
        while Instant::now() < until {
            let mut stream = match listener.accept() {
                Ok((stream, _)) => stream,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(100));
                    continue;
                }
                Err(error) => return Err(error.to_string()),
            };
            let _ = stream.set_nonblocking(false);
            let Some((method, path, body)) = request(&mut stream) else { continue };
            match (method.as_str(), path.as_str()) {
                ("GET", "/oauth") => reply(&mut stream, "200 OK", "text/html; charset=utf-8", PAGE),
                ("POST", "/oauth/answer") => {
                    if param(&body, "state").as_deref() != Some(state.as_str()) {
                        reply(&mut stream, "400 Bad Request", "text/plain", "");
                        continue;
                    }
                    reply(&mut stream, "204 No Content", "text/plain", "");
                    return Ok(Answer { state: state.clone(), ticket: param(&body, "ticket"), error: param(&body, "error") });
                }
                _ => reply(&mut stream, "404 Not Found", "text/plain", ""),
            }
        }
        Err("The sign-in was not finished in time.".to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_keyrooks_own_https_addresses_alone() {
        let url = |text: &str| tauri::Url::parse(text).unwrap();
        assert!(keyrooks(&url("https://account.keyrook.com/#devices")));
        assert!(keyrooks(&url("https://keyrook.com/help/")));
        assert!(!keyrooks(&url("http://account.keyrook.com/")));
        assert!(!keyrooks(&url("https://account.keyrook.com.example.com/")));
        assert!(!keyrooks(&url("https://example.com/?keyrook.com")));
        assert!(!keyrooks(&url("file:///etc/passwd")));
    }

    #[test]
    fn takes_only_a_sign_in_this_app_could_have_started() {
        assert!(word("aB3_-aB3_-aB3_-aB3_-"));
        assert!(!word("short"));
        assert!(!word("has&an=equals&sign&in&it&for&sure"));
        assert_eq!(param("ticket=abc&state=xyz", "state").as_deref(), Some("xyz"));
        assert_eq!(param("state=xyz", "ticket"), None);
    }
}
