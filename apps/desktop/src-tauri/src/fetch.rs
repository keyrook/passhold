//! The window's one way out: a request its worker relays (`Relayed`,
//! apps/web/src/protocol.ts), sent here to the account's server or the files
//! store beside it, and nowhere else however it is asked. The window itself
//! may reach nothing but the app (`connect-src` in tauri.conf.json).
//!
//! It goes out with no `Origin`, as Android's requests do: the window's
//! origin is the same in every Tauri app, so the server must never take it
//! for Passhold's, as it never takes a phone app's. The build
//! names itself in `x-keyrook-client`, which the worker sets.

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;
use std::time::Duration;

/// The account's server, as an origin (scripts/build.mjs, checked by ../extension/scripts/api.mjs).
const API: &str = env!("PASSHOLD_API");
/// The files store beside it, as an origin; empty for a server with none (the kit's).
const FILES: &str = env!("PASSHOLD_FILES");

/// Headers the window does not choose: what the request is, where it is from, what it carries of a browser's.
const NOT_SENT: [&str; 7] = ["host", "origin", "referer", "cookie", "connection", "content-length", "transfer-encoding"];

#[derive(Deserialize)]
pub struct Outgoing {
    url: String,
    method: String,
    headers: Vec<(String, String)>,
    /// Base64; none for a request with no body.
    body: Option<String>,
}

#[derive(Serialize)]
pub struct Incoming {
    status: u16,
    headers: Vec<(String, String)>,
    /// Base64.
    body: String,
}

/// Whether an address is the account's server's or the files store's: the same scheme, host and port, never a lookalike.
fn allowed(url: &reqwest::Url) -> bool {
    [API, FILES].iter().any(|base| !base.is_empty() && reqwest::Url::parse(base).map(|base| base.origin() == url.origin()).unwrap_or(false)) && url.username().is_empty() && url.password().is_none()
}

/// An error and every cause under it, as one line.
fn chain(error: &dyn std::error::Error) -> String {
    let mut said = error.to_string();
    let mut next = error.source();
    while let Some(cause) = next {
        said.push_str(": ");
        said.push_str(&cause.to_string());
        next = cause.source();
    }
    said
}

fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            // A redirect would take a request somewhere the two addresses do not name: an answer is read as it comes.
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(30))
            // Plain http only for a test server on 127.0.0.1, which api.mjs allows and nothing else.
            .https_only(!API.starts_with("http://127.0.0.1:"))
            .build()
            .expect("an HTTP client")
    })
}

/// Sends what the worker relayed, if it is for the account's server or the files store, and hands back the answer as it came.
#[tauri::command]
pub async fn account_fetch(request: Outgoing) -> Result<Incoming, String> {
    let url = reqwest::Url::parse(&request.url).map_err(|_| "That is not an address.".to_string())?;
    if !allowed(&url) {
        return Err("Passhold sends nothing anywhere but to the account's server.".into());
    }
    let method = reqwest::Method::from_bytes(request.method.as_bytes()).map_err(|_| "That is not a request.".to_string())?;
    let mut sending = client().request(method, url);
    for (name, value) in request.headers {
        if NOT_SENT.contains(&name.to_ascii_lowercase().as_str()) {
            continue;
        }
        sending = sending.header(name, value);
    }
    if let Some(body) = request.body {
        sending = sending.body(STANDARD.decode(body).map_err(|_| "That body is not base64.".to_string())?);
    }
    // Why, in full: the engine says only that the server could not be reached, and the reason is what anyone looking into it needs.
    let answer = sending.send().await.map_err(|error| format!("The account's server could not be reached ({}).", chain(&error)))?;
    let status = answer.status().as_u16();
    let headers = answer
        .headers()
        .iter()
        .filter_map(|(name, value)| value.to_str().ok().map(|value| (name.to_string(), value.to_string())))
        .collect();
    let body = answer.bytes().await.map_err(|_| "The account's server's answer was cut short.".to_string())?;
    Ok(Incoming { status, headers, body: STANDARD.encode(body) })
}
