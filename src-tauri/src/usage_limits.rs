//! Account usage limits (the 5-hour and weekly quota) and limit hits, read
//! from the tail of each session's transcript. Local files only, no network.
//!
//! - Codex writes `rate_limits` with every `token_count` event, so its quota
//!   is always known. A hit is an exhausted window, `rate_limit_reached_type`,
//!   or a `usage_limit_exceeded` error event.
//! - Claude Code writes a limit only when a turn is refused: a synthetic
//!   assistant line with `error: "rate_limit"` and `quotaLimits.resetsAt`.
//!   Its live quota comes from the opt-in status line relay (`status_line`).

use crate::config::AgentKind;
use crate::context_usage::read_tail;
use crate::insight::PathCache;
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};

/// Same tail sizes as the context meter: 1 MiB first, 8 MiB when that holds
/// no limit record.
const TAIL_BYTES: u64 = 1024 * 1024;
const TAIL_BYTES_MAX: u64 = 8 * 1024 * 1024;

const FIVE_HOURS: u64 = 300;
const ONE_WEEK: u64 = 10_080;

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct LimitWindow {
    /// Percent of the window consumed, 0 to 100 (or above).
    pub used_percent: f64,
    /// Window length: 300 is the 5-hour limit, 10080 the weekly one.
    pub window_minutes: Option<u64>,
    /// Unix seconds.
    pub resets_at: Option<i64>,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct LimitHit {
    /// Unix seconds, or None when waiting does not lift the limit (credits
    /// used up) or the agent did not say.
    pub resets_at: Option<i64>,
    pub window_minutes: Option<u64>,
}

/// What one session last reported about its account.
#[derive(Serialize, Debug, Clone, PartialEq, Default)]
pub struct SessionLimits {
    /// When the agent reported it, Unix milliseconds.
    pub at: i64,
    pub windows: Vec<LimitWindow>,
    /// Set while the session's newest turn ended on a usage limit.
    pub hit: Option<LimitHit>,
}

fn timestamp_ms(v: &Value) -> i64 {
    v.get("timestamp")
        .and_then(Value::as_str)
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|t| t.timestamp_millis())
        .unwrap_or(0)
}

fn codex_window(v: Option<&Value>) -> Option<LimitWindow> {
    let v = v?;
    Some(LimitWindow {
        used_percent: v.get("used_percent").and_then(Value::as_f64)?,
        window_minutes: v.get("window_minutes").and_then(Value::as_u64),
        resets_at: v.get("resets_at").and_then(Value::as_i64),
    })
}

/// One `token_count` line. `rate_limits` is null for API-key sessions.
fn codex_limits(v: &Value) -> Option<SessionLimits> {
    let limits = v.get("payload")?.get("rate_limits").filter(|l| l.is_object())?;
    let windows: Vec<LimitWindow> = ["primary", "secondary"]
        .iter()
        .filter_map(|k| codex_window(limits.get(*k)))
        .collect();
    let reached = limits.get("rate_limit_reached_type").and_then(Value::as_str);
    if windows.is_empty() && reached.is_none() {
        return None;
    }
    let exhausted = exhausted_window(&windows);
    let hit = match reached {
        // Waiting for a window does not bring back spent workspace credits.
        Some(kind) if kind.contains("credits") => Some(LimitHit { resets_at: None, window_minutes: None }),
        Some(_) => Some(hit_for(exhausted)),
        None => exhausted.map(|w| hit_for(Some(w))),
    };
    Some(SessionLimits { at: timestamp_ms(v), windows, hit })
}

/// The used-up window that resets last: work resumes only after it.
fn exhausted_window(windows: &[LimitWindow]) -> Option<&LimitWindow> {
    windows
        .iter()
        .filter(|w| w.used_percent >= 100.0)
        .max_by_key(|w| w.resets_at.unwrap_or(i64::MAX))
}

fn hit_for(window: Option<&LimitWindow>) -> LimitHit {
    LimitHit {
        resets_at: window.and_then(|w| w.resets_at),
        window_minutes: window.and_then(|w| w.window_minutes),
    }
}

/// Newest limits in a Codex rollout. A `usage_limit_exceeded` error newer
/// than the newest quota line marks that quota as hit.
fn codex_limits_in(text: &str) -> Option<SessionLimits> {
    let mut refused = false;
    for line in text.lines().rev() {
        // Cheap filter: most lines are large and irrelevant.
        if !line.contains("rate_limits") && !line.contains("usage_limit_exceeded") {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        if v.get("type").and_then(Value::as_str) != Some("event_msg") {
            continue;
        }
        let payload = v.get("payload");
        match payload.and_then(|p| p.get("type")).and_then(Value::as_str) {
            Some("error") => {
                refused |= payload.and_then(|p| p.get("codex_error_info")).and_then(Value::as_str)
                    == Some("usage_limit_exceeded");
            }
            Some("token_count") => {
                if let Some(mut limits) = codex_limits(&v) {
                    if refused && limits.hit.is_none() {
                        limits.hit = Some(hit_for(None));
                    }
                    return Some(limits);
                }
            }
            _ => {}
        }
    }
    None
}

/// The limit Claude's newest main-thread turn ended on, if any. A real reply
/// after a refusal clears it.
fn claude_limits_in(text: &str) -> Option<SessionLimits> {
    for line in text.lines().rev() {
        if !line.contains("\"assistant\"") {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        if v.get("type").and_then(Value::as_str) != Some("assistant")
            || v.get("isSidechain").and_then(Value::as_bool) == Some(true)
        {
            continue;
        }
        let at = timestamp_ms(&v);
        if v.get("error").and_then(Value::as_str) == Some("rate_limit") {
            // Without `quotaLimits` it is a plain 429 that Claude retries.
            let quota = v.get("quotaLimits").filter(|q| q.is_object())?;
            let window_minutes = match quota.get("rateLimitType").and_then(Value::as_str) {
                Some("five_hour") => Some(FIVE_HOURS),
                Some("seven_day") => Some(ONE_WEEK),
                _ => None, // per-model and other limits
            };
            let resets_at = quota.get("resetsAt").and_then(Value::as_i64);
            return Some(SessionLimits { at, windows: Vec::new(), hit: Some(LimitHit { resets_at, window_minutes }) });
        }
        let model = v.get("message").and_then(|m| m.get("model")).and_then(Value::as_str);
        if model != Some("<synthetic>") {
            return Some(SessionLimits { at, ..Default::default() });
        }
    }
    None
}

pub fn limits_in(text: &str, agent: &AgentKind) -> Option<SessionLimits> {
    match agent {
        AgentKind::Codex => codex_limits_in(text),
        AgentKind::Claude => claude_limits_in(text),
        _ => None,
    }
}

fn limits_from_file(path: &Path, agent: &AgentKind) -> std::io::Result<Option<SessionLimits>> {
    let len = std::fs::metadata(path)?.len();
    let found = limits_in(&read_tail(path, TAIL_BYTES)?, agent);
    if found.is_some() || len <= TAIL_BYTES {
        return Ok(found);
    }
    Ok(limits_in(&read_tail(path, TAIL_BYTES_MAX)?, agent))
}

#[derive(Default)]
struct Entry {
    paths: PathCache,
    /// File and length the cached result was read at.
    read_at: Option<(PathBuf, u64)>,
    limits: Option<SessionLimits>,
}

fn cache() -> MutexGuard<'static, HashMap<String, Entry>> {
    static CACHE: OnceLock<Mutex<HashMap<String, Entry>>> = OnceLock::new();
    CACHE.get_or_init(Default::default).lock().unwrap_or_else(|p| p.into_inner())
}

/// Limits for one terminal: its transcript plus, for Claude, the quota its
/// status line reported. Blocking: call from `spawn_blocking`.
pub fn limits_for_terminal(id: &str, agent: &AgentKind, session_id: &str, cwd: &str) -> Option<SessionLimits> {
    let limits = transcript_limits(id, agent, session_id, cwd);
    let Some((at, windows)) = crate::status_line::reading_for(id) else { return limits };
    let hit = limits.as_ref().and_then(|l| l.hit.clone());
    // A hit keeps its own time, so newer quota elsewhere can still clear it.
    let at = limits.filter(|l| l.hit.is_some()).map_or(at, |l| l.at);
    Some(SessionLimits { at, windows, hit })
}

/// Re-read only when the transcript changed.
fn transcript_limits(id: &str, agent: &AgentKind, session_id: &str, cwd: &str) -> Option<SessionLimits> {
    if !matches!(agent, AgentKind::Codex | AgentKind::Claude) {
        return None;
    }
    let provider = crate::session_provider::provider_for(agent);
    let mut map = cache();
    let entry = map.entry(id.to_string()).or_default();
    let key = (session_id.to_string(), cwd.to_string(), agent.clone());
    let path = entry.paths.resolve(key, || provider.transcript_path(cwd, session_id))?;
    let len = std::fs::metadata(&path).ok()?.len();
    let stamp = (path, len);
    if entry.read_at.as_ref() == Some(&stamp) {
        return entry.limits.clone();
    }
    match limits_from_file(&stamp.0, agent) {
        Ok(limits) => {
            entry.read_at = Some(stamp);
            entry.limits = limits.clone();
            limits
        }
        Err(e) => {
            crate::error_reporter::report_bg("usage_limits_read", format!("Failed to read transcript: {}", e));
            None
        }
    }
}

/// Drop cached state for terminals that no longer exist.
pub fn retain(live_ids: &[String]) {
    cache().retain(|id, _| live_ids.contains(id));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn codex(primary: f64, secondary: f64, reached: &str) -> String {
        format!(
            r#"{{"timestamp":"2026-12-14T14:14:21.117Z","type":"event_msg","payload":{{"type":"token_count","info":null,"rate_limits":{{"limit_id":"codex","primary":{{"used_percent":{primary},"window_minutes":300,"resets_at":1797271852}},"secondary":{{"used_percent":{secondary},"window_minutes":10080,"resets_at":1797858652}},"plan_type":"team","rate_limit_reached_type":{reached}}}}}}}"#
        )
    }
    const CODEX_REFUSED: &str = r#"{"timestamp":"2026-12-14T14:15:00.000Z","type":"event_msg","payload":{"type":"error","message":"You've hit your usage limit.","codex_error_info":"usage_limit_exceeded"}}"#;

    // Shape recorded by Claude Code 2.1.330.
    const CLAUDE_HIT: &str = r#"{"type":"assistant","isSidechain":false,"timestamp":"2026-11-22T14:47:08.247Z","message":{"model":"<synthetic>","content":[{"type":"text","text":"You've hit your 5-hour limit"}]},"apiError":"usage_limit_reached","quotaLimits":{"status":"rejected","resetsAt":1795363200,"rateLimitType":"five_hour"},"error":"rate_limit","isApiErrorMessage":true}"#;
    const CLAUDE_REPLY: &str = r#"{"type":"assistant","isSidechain":false,"timestamp":"2026-11-22T16:01:00.000Z","message":{"model":"claude-opus-5-5","usage":{"input_tokens":1}}}"#;

    #[test]
    fn codex_reports_both_windows_without_a_hit() {
        let l = limits_in(&codex(3.0, 0.0, "null"), &AgentKind::Codex).unwrap();
        assert_eq!(l.at, 1797257661117);
        assert_eq!(l.windows.len(), 2);
        assert_eq!(l.windows[0], LimitWindow { used_percent: 3.0, window_minutes: Some(300), resets_at: Some(1797271852) });
        assert_eq!(l.hit, None);
    }

    #[test]
    fn codex_hit_waits_for_the_last_exhausted_window() {
        let l = limits_in(&codex(100.0, 40.0, r#""rate_limit_reached""#), &AgentKind::Codex).unwrap();
        assert_eq!(l.hit, Some(LimitHit { resets_at: Some(1797271852), window_minutes: Some(300) }));
        let both = limits_in(&codex(100.0, 100.0, "null"), &AgentKind::Codex).unwrap();
        assert_eq!(both.hit.unwrap().resets_at, Some(1797858652));
    }

    #[test]
    fn codex_spent_credits_have_no_reset_time() {
        let l = limits_in(&codex(100.0, 0.0, r#""workspace_member_credits_depleted""#), &AgentKind::Codex).unwrap();
        assert_eq!(l.hit, Some(LimitHit { resets_at: None, window_minutes: None }));
    }

    #[test]
    fn codex_refusal_event_marks_a_hit_until_newer_quota_arrives() {
        let refused = format!("{}\n{}", codex(99.0, 0.0, "null"), CODEX_REFUSED);
        assert!(limits_in(&refused, &AgentKind::Codex).unwrap().hit.is_some());
        let recovered = format!("{refused}\n{}", codex(1.0, 0.0, "null"));
        assert_eq!(limits_in(&recovered, &AgentKind::Codex).unwrap().hit, None);
    }

    #[test]
    fn codex_api_key_sessions_have_no_limits() {
        let line = r#"{"type":"event_msg","payload":{"type":"token_count","info":null,"rate_limits":null}}"#;
        assert_eq!(limits_in(line, &AgentKind::Codex), None);
    }

    #[test]
    fn quoted_limit_text_in_a_message_is_not_a_hit() {
        let quoted = r#"{"type":"response_item","payload":{"type":"message","text":"usage_limit_exceeded rate_limits"}}"#;
        let text = format!("{}\n{quoted}", codex(3.0, 0.0, "null"));
        assert_eq!(limits_in(&text, &AgentKind::Codex).unwrap().hit, None);
    }

    #[test]
    fn claude_hit_carries_the_reset_time() {
        let l = limits_in(CLAUDE_HIT, &AgentKind::Claude).unwrap();
        assert_eq!(l.hit, Some(LimitHit { resets_at: Some(1795363200), window_minutes: Some(300) }));
    }

    #[test]
    fn claude_reply_after_a_hit_clears_it() {
        let text = format!("{CLAUDE_HIT}\n{CLAUDE_REPLY}");
        assert_eq!(limits_in(&text, &AgentKind::Claude).unwrap().hit, None);
    }

    #[test]
    fn claude_other_errors_and_subagents_do_not_hide_or_raise_a_hit() {
        let overloaded = r#"{"type":"assistant","isSidechain":false,"message":{"model":"<synthetic>"},"error":"server_error"}"#;
        assert!(limits_in(&format!("{CLAUDE_HIT}\n{overloaded}"), &AgentKind::Claude).unwrap().hit.is_some());
        let sidechain = CLAUDE_HIT.replace("\"isSidechain\":false", "\"isSidechain\":true");
        assert_eq!(limits_in(&format!("{CLAUDE_REPLY}\n{sidechain}"), &AgentKind::Claude).unwrap().hit, None);
    }

    #[test]
    fn other_agents_have_no_limits() {
        assert_eq!(limits_in(CLAUDE_HIT, &AgentKind::Cursor), None);
    }
}
