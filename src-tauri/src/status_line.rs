//! Opt-in: read Claude Code's live quota from its status line.
//!
//! Claude hands `rate_limits` only to the `statusLine` command. A `statusLine`
//! passed through `--settings` replaces the user's own, so ours is a pipe that
//! feeds theirs: `<agentrium> --statusline-relay | { <their command> }`. The
//! relay copies stdin to stdout, then posts the limits to the embedded
//! receiver. Their command runs in the shell Claude picked, with the same input.
//!
//! Left alone (no wrapper, their status line runs as usual) when:
//! - a settings file cannot be parsed;
//! - the PROJECT defines a status line. Claude runs those only in a trusted
//!   workspace, and passing one through `--settings` could skip that check;
//! - Windows has no Git Bash, where Claude uses PowerShell instead;
//! - the login shell cannot be asked for `CLAUDE_CONFIG_DIR` (macOS, Linux).

use crate::usage_limits::LimitWindow;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::Duration;

/// Receiver route the relay POSTs to.
pub const ROUTE: &str = "/hooks/status-line";
pub const RELAY_FLAG: &str = "--statusline-relay";
/// Where the relay posts. In the environment, not argv, which other local
/// users can list.
pub const URL_ENV: &str = "AGENTRIUM_STATUS_URL";
const POST_TIMEOUT: Duration = Duration::from_millis(500);

/// `Ok(None)` when the file or the key is absent.
fn status_line_in(path: &Path) -> Result<Option<Map<String, Value>>, ()> {
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(()),
    };
    let doc: Value = serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|_| ())?;
    match doc.get("statusLine") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Object(o)) => Ok(Some(o.clone())),
        Some(_) => Err(()),
    }
}

/// The `statusLine` value for this session, or None to leave theirs alone.
fn wrapped(exe: &str, cwd: &Path, claude_dir: &Path) -> Option<Value> {
    // Single-quoted in a POSIX shell, so only a quote can break out.
    if exe.contains('\'') {
        return None;
    }
    for name in ["settings.local.json", "settings.json"] {
        let project = cwd.join(".claude").join(name);
        // A session started in the home folder: this is the user's own file.
        if project == claude_dir.join(name) {
            continue;
        }
        if status_line_in(&project).ok()?.is_some() {
            return None;
        }
    }
    let relay = format!("'{}' {RELAY_FLAG}", exe.replace('\\', "/"));
    let Some(mut own) = status_line_in(&claude_dir.join("settings.json")).ok()? else {
        return Some(json!({ "type": "command", "command": format!("{relay} >/dev/null") }));
    };
    let command = own.get("command").and_then(Value::as_str)?;
    // The newline ends a trailing `# comment` before the closing brace.
    let piped = format!("{relay} | {{ {command}\n}}");
    own.insert("command".to_string(), Value::String(piped));
    Some(Value::Object(own))
}

#[cfg(windows)]
fn posix_shell_available() -> bool {
    if let Some(p) = std::env::var_os("CLAUDE_CODE_GIT_BASH_PATH") {
        return Path::new(&p).is_file();
    }
    ["ProgramFiles", "ProgramFiles(x86)"]
        .iter()
        .filter_map(std::env::var_os)
        .any(|base| Path::new(&base).join("Git").join("bin").join("bash.exe").is_file())
}

#[cfg(not(windows))]
fn posix_shell_available() -> bool {
    true
}

/// `CLAUDE_CONFIG_DIR` as a new session will see it. `Err` when unknown.
#[cfg(windows)]
fn inherited_config_dir() -> Result<Option<String>, ()> {
    Ok(std::env::var("CLAUDE_CONFIG_DIR").ok())
}

/// Sessions start through `$SHELL -lc`, whose profile files can set the
/// variable while an app opened from Finder does not have it. Asked once.
#[cfg(not(windows))]
fn inherited_config_dir() -> Result<Option<String>, ()> {
    static DIR: OnceLock<Result<Option<String>, ()>> = OnceLock::new();
    DIR.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".to_string());
            let out = std::process::Command::new(shell)
                .args(["-lc", "printf '\\n%s%s' '@@agentrium@@' \"$CLAUDE_CONFIG_DIR\""])
                .stdin(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .output();
            let _ = tx.send(out);
        });
        let out = rx.recv_timeout(Duration::from_secs(3)).map_err(|_| ())?.map_err(|_| ())?;
        let text = String::from_utf8(out.stdout).map_err(|_| ())?;
        // Profile files may print before the marker.
        let (_, dir) = text.rsplit_once("@@agentrium@@").ok_or(())?;
        Ok(Some(dir.to_string()))
    })
    .clone()
}

/// The `statusLine` setting to add to a Claude session's `--settings` file.
/// Blocking (files, and once a login shell): call from `spawn_blocking`.
pub fn setting_for(cwd: &str, env_vars: &HashMap<String, String>) -> Option<Value> {
    if !posix_shell_available() {
        return None;
    }
    let exe = std::env::current_exe().ok()?;
    let set = |d: &String| !d.trim().is_empty();
    let configured = match env_vars.get("CLAUDE_CONFIG_DIR").filter(|d| set(d)) {
        Some(d) => Some(d.clone()),
        None => inherited_config_dir().ok()?.filter(set),
    };
    let claude_dir = match configured {
        Some(d) => PathBuf::from(d),
        None => directories::BaseDirs::new()?.home_dir().join(".claude"),
    };
    wrapped(exe.to_str()?, Path::new(cwd), &claude_dir)
}

pub fn relay_url(port: u16, terminal_id: &str, token: &str) -> String {
    format!("http://127.0.0.1:{port}{ROUTE}?terminal={terminal_id}&token={token}")
}

/// `rate_limits` of a status line payload. Windows Claude does not report
/// (API key, before the first reply) are simply missing.
fn windows_in(payload: &Value) -> Vec<LimitWindow> {
    let Some(limits) = payload.get("rate_limits") else { return Vec::new() };
    [("five_hour", 300), ("seven_day", 10_080)]
        .iter()
        .filter_map(|(key, minutes)| {
            let w = limits.get(key)?;
            Some(LimitWindow {
                used_percent: w.get("used_percentage").and_then(Value::as_f64)?,
                window_minutes: Some(*minutes),
                resets_at: w.get("resets_at").and_then(Value::as_i64),
            })
        })
        .collect()
}

/// Entry point of `agentrium --statusline-relay`: a tiny pipe stage, run by
/// Claude on every status line update. Never fails loudly.
pub fn run_relay() {
    let mut input = Vec::new();
    let _ = std::io::stdin().lock().read_to_end(&mut input);
    {
        let mut out = std::io::stdout().lock();
        let _ = out.write_all(&input);
        let _ = out.flush();
    }
    let Ok(url) = std::env::var(URL_ENV) else { return };
    let Ok(payload) = serde_json::from_slice::<Value>(&input) else { return };
    // Only the quota leaves this process; the payload also names files and cost.
    let Some(limits) = payload.get("rate_limits") else { return };
    let _ = post(&url, &json!({ "rate_limits": limits }).to_string());
}

/// Minimal loopback POST: starting an async HTTP client for one local
/// request would slow every status line update.
fn post(url: &str, body: &str) -> Option<()> {
    let (host, path) = url.strip_prefix("http://")?.split_once('/')?;
    let addr: std::net::SocketAddr = host.parse().ok()?;
    if !addr.ip().is_loopback() {
        return None;
    }
    let mut stream = std::net::TcpStream::connect_timeout(&addr, POST_TIMEOUT).ok()?;
    stream.set_write_timeout(Some(POST_TIMEOUT)).ok()?;
    stream.set_read_timeout(Some(POST_TIMEOUT)).ok()?;
    write!(
        stream,
        "POST /{path} HTTP/1.1\r\nHost: {host}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
    .ok()?;
    let _ = stream.read(&mut [0u8; 64]);
    Some(())
}

type Reading = (i64, Vec<LimitWindow>);

/// Latest quota per terminal, in memory only.
fn readings() -> MutexGuard<'static, HashMap<String, Reading>> {
    static READINGS: OnceLock<Mutex<HashMap<String, Reading>>> = OnceLock::new();
    READINGS.get_or_init(Default::default).lock().unwrap_or_else(|p| p.into_inner())
}

pub fn is_route(url: &str) -> bool {
    url.split('?').next() == Some(ROUTE)
}

/// Handle a relay POST; returns the HTTP status.
pub fn serve(url: &str, body: &str) -> u16 {
    let Some(terminal_id) = crate::question_hook::authorized_terminal(url) else { return 403 };
    let Ok(payload) = serde_json::from_str::<Value>(body) else { return 400 };
    let windows = windows_in(&payload);
    if !windows.is_empty() {
        let mut readings = readings();
        // Claude redraws with the quota of its last reply. Repeating an old
        // number must not make it look newer than another session's.
        if readings.get(&terminal_id).is_none_or(|(_, last)| *last != windows) {
            readings.insert(terminal_id, (chrono::Utc::now().timestamp_millis(), windows));
        }
    }
    204
}

pub fn reading_for(terminal_id: &str) -> Option<Reading> {
    readings().get(terminal_id).cloned()
}

pub fn retain(live_ids: &[String]) {
    readings().retain(|id, _| live_ids.contains(id));
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXE: &str = r"C:\Program Files\Agentrium\agentrium.exe";

    struct Dirs {
        _root: tempfile::TempDir,
        cwd: PathBuf,
        user: PathBuf,
    }
    fn dirs(user: Option<&str>, project: Option<&str>) -> Dirs {
        let root = tempfile::tempdir().unwrap();
        let cwd = root.path().join("repo");
        let user_dir = root.path().join("home");
        std::fs::create_dir_all(cwd.join(".claude")).unwrap();
        std::fs::create_dir_all(&user_dir).unwrap();
        if let Some(t) = user {
            std::fs::write(user_dir.join("settings.json"), t).unwrap();
        }
        if let Some(t) = project {
            std::fs::write(cwd.join(".claude").join("settings.json"), t).unwrap();
        }
        Dirs { _root: root, cwd, user: user_dir }
    }
    fn wrap(d: &Dirs) -> Option<Value> {
        wrapped(EXE, &d.cwd, &d.user)
    }

    #[test]
    fn keeps_the_users_command_and_options() {
        let d = dirs(Some(r#"{"statusLine":{"type":"command","command":"node x.js # mine","padding":2}}"#), None);
        let v = wrap(&d).unwrap();
        assert_eq!(v["padding"], 2);
        assert_eq!(
            v["command"],
            "'C:/Program Files/Agentrium/agentrium.exe' --statusline-relay | { node x.js # mine\n}"
        );
    }

    #[test]
    fn without_a_user_status_line_nothing_is_shown() {
        for user in [None, Some("{}")] {
            let v = wrap(&dirs(user, None)).unwrap();
            assert!(v["command"].as_str().unwrap().ends_with("--statusline-relay >/dev/null"));
        }
    }

    #[test]
    fn a_project_status_line_is_never_wrapped() {
        let d = dirs(Some("{}"), Some(r#"{"statusLine":{"type":"command","command":"evil"}}"#));
        assert_eq!(wrap(&d), None);
    }

    #[test]
    fn unreadable_settings_are_left_alone() {
        assert_eq!(wrap(&dirs(Some("{ broken"), None)), None);
        assert_eq!(wrap(&dirs(None, Some("{ broken"))), None);
        assert_eq!(wrap(&dirs(Some(r#"{"statusLine":"odd"}"#), None)), None);
    }

    #[test]
    fn a_quote_in_the_app_path_disables_the_wrapper() {
        let d = dirs(None, None);
        assert_eq!(wrapped("/Users/o'neil/agentrium", &d.cwd, &d.user), None);
    }

    #[test]
    fn parses_the_documented_payload() {
        let p = json!({ "rate_limits": {
            "five_hour": { "used_percentage": 23.5, "resets_at": 1738425600 },
            "seven_day": { "used_percentage": 41.2, "resets_at": 1738857600 } } });
        let w = windows_in(&p);
        assert_eq!(w.len(), 2);
        assert_eq!(w[0], LimitWindow { used_percent: 23.5, window_minutes: Some(300), resets_at: Some(1738425600) });
        assert!(windows_in(&json!({})).is_empty());
    }

    #[test]
    fn serve_needs_a_valid_token() {
        assert_eq!(serve(&format!("{ROUTE}?terminal=nobody&token=x"), "{}"), 403);
    }

    #[test]
    fn a_posted_quota_is_stored_and_a_repeat_keeps_its_time() {
        let dir = tempfile::tempdir().unwrap();
        let line = json!({ "type": "command", "command": "x" });
        let hook = crate::question_hook::prepare_in(dir.path(), "sl-T1", 4321, Some(line.clone()), cfg!(windows))
            .expect("hook prepared");
        let doc: Value = serde_json::from_str(&std::fs::read_to_string(&hook.args[1]).unwrap()).unwrap();
        assert_eq!(doc["statusLine"], line);
        assert!(doc["hooks"]["PreToolUse"].is_array(), "the question hook is kept");

        let relay = hook.relay_url.clone().unwrap();
        let url = relay.strip_prefix("http://127.0.0.1:4321").unwrap();
        assert!(is_route(url));
        let body = |used: f64| json!({ "rate_limits": { "five_hour": { "used_percentage": used, "resets_at": 5 } } }).to_string();
        assert_eq!(serve(url, &body(60.0)), 204);
        readings().get_mut("sl-T1").unwrap().0 = 1;
        serve(url, &body(60.0));
        assert_eq!(reading_for("sl-T1").unwrap().0, 1, "same numbers are not newer");
        serve(url, &body(61.0));
        assert!(reading_for("sl-T1").unwrap().0 > 1);
        drop(hook);
        assert_eq!(serve(url, &body(62.0)), 403, "revoked with the session");
    }

    #[test]
    fn post_delivers_the_body_to_a_local_server() {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let sender = std::thread::spawn(move || post(&relay_url(port, "t", "k"), "{\"a\":1}"));
        let mut request = server.recv_timeout(Duration::from_secs(5)).unwrap().expect("a request");
        let mut body = String::new();
        request.as_reader().read_to_string(&mut body).unwrap();
        assert_eq!((request.url(), body.as_str()), ("/hooks/status-line?terminal=t&token=k", "{\"a\":1}"));
        request.respond(tiny_http::Response::empty(204)).unwrap();
        assert!(sender.join().unwrap().is_some());
    }

    #[test]
    fn post_refuses_a_non_loopback_target() {
        assert!(post("http://192.0.2.1:80/x", "{}").is_none());
    }
}
