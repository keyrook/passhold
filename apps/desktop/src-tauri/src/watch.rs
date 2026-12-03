//! What locks the vault from outside the window (docs/security.md, Passhold
//! for desktop): the screen locking, the session switched or disconnected, the
//! computer sleeping. The window cannot learn them itself — a hidden page's
//! timers are slowed, and Windows never tells a page it is hidden (D0) — so
//! the app looks every two seconds and tells the window, which locks at once.
//!
//! Sleep is a gap: the wall clock moved on further than the monotonic one,
//! which stops while the computer sleeps. The screen's lock is the system's
//! own word: Quartz's session on a Mac, the terminal services session on
//! Windows, logind's on Linux, where there is one to ask.

use std::time::{Duration, Instant, SystemTime};
use tauri::{AppHandle, Emitter};

/// The event the window listens for, with why it is told to lock.
pub const LOCK_EVENT: &str = "passhold:lock";
const EVERY: Duration = Duration::from_secs(2);
/// More than a tick's slack, less than any sleep worth the name.
const SLEPT: Duration = Duration::from_secs(10);

/// Why to lock, from two looks two seconds apart: none when nothing changed.
pub fn why(locked_before: Option<bool>, locked_now: Option<bool>, wall: Duration, monotonic: Duration) -> Option<&'static str> {
    if wall > monotonic + SLEPT {
        return Some("sleep");
    }
    // From unlocked to locked: a session that started locked (a service, a runner) never says it again and again.
    if locked_now == Some(true) && locked_before != Some(true) {
        return Some("screen");
    }
    None
}

pub fn watch(app: AppHandle) {
    std::thread::spawn(move || {
        let mut before = screen_locked();
        let mut wall = SystemTime::now();
        let mut monotonic = Instant::now();
        loop {
            std::thread::sleep(EVERY);
            let now = screen_locked();
            let wall_gap = SystemTime::now().duration_since(wall).unwrap_or_default();
            let monotonic_gap = monotonic.elapsed();
            if let Some(reason) = why(before, now, wall_gap, monotonic_gap) {
                let _ = app.emit(LOCK_EVENT, reason);
            }
            before = now;
            wall = SystemTime::now();
            monotonic = Instant::now();
        }
    });
}

/// Locked, or not the session at the screen: Quartz's own keys for the console's session.
#[cfg(target_os = "macos")]
fn screen_locked() -> Option<bool> {
    use core_foundation::base::{CFType, TCFType};
    use core_foundation::boolean::CFBoolean;
    use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
    use core_foundation::string::CFString;
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGSessionCopyCurrentDictionary() -> CFDictionaryRef;
    }
    let raw = unsafe { CGSessionCopyCurrentDictionary() };
    if raw.is_null() {
        // No window server session at all: the app is not on a screen anyone sits at.
        return None;
    }
    let session: CFDictionary<CFString, CFType> = unsafe { CFDictionary::wrap_under_create_rule(raw) };
    let flag = |name: &'static str| session.find(CFString::from_static_string(name)).and_then(|value| value.downcast::<CFBoolean>()).map(bool::from);
    let locked = flag("CGSSessionScreenIsLocked").unwrap_or(false);
    let at_screen = flag("kCGSSessionOnConsoleKey").unwrap_or(true);
    Some(locked || !at_screen)
}

/// Locked, or disconnected: the session's own flags, from terminal services.
#[cfg(windows)]
fn screen_locked() -> Option<bool> {
    use windows::core::PWSTR;
    use windows::Win32::System::RemoteDesktop::{WTSFreeMemory, WTSQuerySessionInformationW, WTSSessionInfoEx, WTSActive, WTSINFOEXW, WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION, WTS_SESSIONSTATE_LOCK};
    let mut buffer = PWSTR::null();
    let mut bytes = 0u32;
    unsafe {
        WTSQuerySessionInformationW(Some(WTS_CURRENT_SERVER_HANDLE), WTS_CURRENT_SESSION, WTSSessionInfoEx, &mut buffer, &mut bytes).ok()?;
        if buffer.is_null() || (bytes as usize) < std::mem::size_of::<WTSINFOEXW>() {
            return None;
        }
        let info = &*(buffer.0 as *const WTSINFOEXW);
        let session = &info.Data.WTSInfoExLevel1;
        // Read before the buffer goes back to the system.
        let locked = session.SessionFlags as u32 == WTS_SESSIONSTATE_LOCK || session.SessionState != WTSActive;
        WTSFreeMemory(buffer.0 as _);
        Some(locked)
    }
}

/// Locked, or not the active session: logind's word, where the session has an id to ask by.
#[cfg(all(unix, not(target_os = "macos")))]
fn screen_locked() -> Option<bool> {
    let id = std::env::var("XDG_SESSION_ID").ok()?;
    let out = std::process::Command::new("loginctl").args(["show-session", &id, "-p", "LockedHint", "-p", "Active"]).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let locked = text.lines().any(|line| line == "LockedHint=yes");
    let active = !text.lines().any(|line| line == "Active=no");
    Some(locked || !active)
}

#[cfg(test)]
mod tests {
    use super::*;

    const TICK: Duration = Duration::from_secs(2);

    #[test]
    fn locks_when_the_screen_locks_and_not_again_while_it_stays_locked() {
        assert_eq!(why(Some(false), Some(true), TICK, TICK), Some("screen"));
        assert_eq!(why(Some(true), Some(true), TICK, TICK), None);
        assert_eq!(why(Some(true), Some(false), TICK, TICK), None);
        assert_eq!(why(Some(false), Some(false), TICK, TICK), None);
    }

    #[test]
    fn a_session_that_cannot_be_asked_never_locks_by_itself() {
        assert_eq!(why(None, None, TICK, TICK), None);
        assert_eq!(why(None, Some(true), TICK, TICK), Some("screen"));
    }

    #[test]
    fn locks_after_a_sleep_the_monotonic_clock_did_not_count() {
        assert_eq!(why(Some(false), Some(false), Duration::from_secs(3600), TICK), Some("sleep"));
        // A slow tick, or a busy computer, is not a sleep.
        assert_eq!(why(Some(false), Some(false), Duration::from_secs(9), Duration::from_secs(8)), None);
    }
}
