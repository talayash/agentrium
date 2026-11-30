//! Orchestrate mode: a Claude "planner" terminal drives worker sessions
//! through a small MCP server on the embedded receiver (`otel_receiver`,
//! route `/mcp`). Only planner terminals get it, via `--mcp-config=<private
//! file>` carrying a per-terminal token, so no worker can spawn sessions.
//!
//! Rust only authenticates and relays: each `tools/call` is emitted to the
//! frontend as `orchestrator-call`, and the frontend (which owns workers, the
//! session limit and the queue) answers with `orchestrator_reply`. The limit
//! is enforced there, never by the prompt.
//!
//! Facts read from the installed Claude Code 2.1.332 (`--help` and bundle
//! strings, never run):
//! (a) `--mcp-config <configs...>` and `--allowedTools <tools...>` are
//!     variadic commander options, which swallow the following positional
//!     args (the initial prompt). The `--flag=value` form takes exactly one
//!     value, so both are passed that way.
//! (b) http servers: `{type: "http" | "streamable-http", url, headers,
//!     timeout, ...}`; `timeout` is the "Per-server tool-call timeout in
//!     milliseconds ... Hard wall-clock limit per call".
//! (c) The server's `initialize.instructions` reach the model's system
//!     prompt, so the planner's role survives `/compact`.
//! The transport is MCP Streamable HTTP without SSE: every POST is answered
//! with one JSON body (or 202 for notifications) and GET is refused with 405,
//! which the spec allows for servers that offer no stream.

use crate::commands::wrap_cmd;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Mutex, MutexGuard, OnceLock};
use std::time::Duration;
use tauri::command;

pub const ROUTE: &str = "/mcp";
/// MCP server name; tools appear to Claude as `mcp__agentrium__<tool>`.
pub const SERVER_NAME: &str = "agentrium";
/// Tool-call ceiling Claude applies to this server, in ms. Above the longest
/// relay (`wait_for_workers` at its cap) so the app always answers first.
const CLAUDE_TOOL_TIMEOUT_MS: u64 = 180_000;
/// How long a normal tool call may wait for the frontend.
const RELAY_TIMEOUT: Duration = Duration::from_secs(60);
/// For tools that commit and merge: a slow pre-commit hook must not make a
/// completed merge look failed. Below CLAUDE_TOOL_TIMEOUT_MS.
const SLOW_RELAY_TIMEOUT: Duration = Duration::from_secs(170);
const WAIT_DEFAULT_SECS: u64 = 60;
const WAIT_MAX_SECS: u64 = 120;
/// Relays waiting on the UI at once. Each holds one receiver thread.
const MAX_PENDING: usize = 16;
const DEFAULT_PROTOCOL: &str = "2025-06-18";

const TOOL_NAMES: [&str; 8] = [
    "spawn_worker", "list_workers", "wait_for_workers", "finish_worker", "wait_for_plans", "submit_plan", "finish", "start_qa",
];

const INSTRUCTIONS: &str = "You are the planner of an Agentrium orchestration. You run in the \
integration worktree: its branch collects all finished work. Plan, delegate and review; do not \
implement the tasks yourself.\n\
- If the orchestration has plan drafters, call wait_for_plans before delegating, then pick or \
combine the drafts and record the result with submit_plan.\n\
- Commit shared contracts (types, interfaces, schemas) to your branch before spawning the workers \
that depend on them.\n\
- Split the goal into tasks that touch different files, and hand each to a worker with \
spawn_worker. Give each the files or folders it owns: the app never runs two workers that own the \
same path at once, and tells each worker which files the others are changing. Use after for a \
task that builds on another: it starts once those are merged. A worker is a coding agent in its \
own git worktree, branched from your branch's commit when it starts. It sees only your brief, so \
make each brief complete: goal, files, constraints, how to verify.\n\
- The app limits how many workers are open at once. Spawning past the limit queues the worker; \
it starts when a slot frees. A worker keeps its slot until you finish it.\n\
- Call wait_for_workers instead of polling. When a worker is done, review its changes (read its \
worktree, run its tests), then finish_worker: merge squashes it into your branch, discard drops \
it. Spawn a follow-up worker for fixes rather than editing yourself; commit any small glue edit \
you do make.\n\
- When every task is merged, call start_qa once: two QA sessions independently review and fix \
the combined result. wait_for_workers then waits for them; review both worktrees and call finish \
with the better one (or none). finish merges it, commits any leftovers and hands the user the \
branch and a summary.\n\
- Never merge into, rebase or push any other branch. The user takes the result from here.";

/// Live planner terminal: its token, orchestration and MCP config file.
struct Planner {
    token: String,
    orchestration_id: String,
    config_path: Option<PathBuf>,
}

/// Planner terminals by terminal id, in memory only.
#[derive(Default)]
pub(crate) struct Registry {
    planners: HashMap<String, Planner>,
}

impl Registry {
    fn issue(&mut self, terminal_id: &str, orchestration_id: &str) -> String {
        let token = uuid::Uuid::new_v4().simple().to_string();
        self.planners.insert(
            terminal_id.to_string(),
            Planner { token: token.clone(), orchestration_id: orchestration_id.to_string(), config_path: None },
        );
        token
    }

    fn plans(&self, orchestration_id: &str) -> bool {
        self.planners.values().any(|p| p.orchestration_id == orchestration_id)
    }

    fn revoke(&mut self, terminal_id: &str) -> Option<PathBuf> {
        self.planners.remove(terminal_id).and_then(|p| p.config_path)
    }
}

/// An authenticated tool call for the frontend.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub(crate) struct ToolCall {
    pub terminal_id: String,
    pub orchestration_id: String,
    pub tool: String,
    pub args: Value,
}

#[derive(Debug, PartialEq)]
pub(crate) enum Outcome {
    /// Answer now: HTTP status and an optional JSON body.
    Reply(u16, Option<Value>),
    /// Relay to the frontend, then answer `rpc_id` with its result.
    Relay { rpc_id: Value, call: ToolCall },
}

pub fn is_route(url: &str) -> bool {
    url.split('?').next() == Some(ROUTE)
}

fn rpc_result(id: &Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn rpc_error(id: &Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

fn tool_result(id: &Value, ok: bool, text: &str) -> Value {
    rpc_result(id, json!({ "content": [{ "type": "text", "text": text }], "isError": !ok }))
}

fn tools() -> Value {
    json!([
        {
            "name": "spawn_worker",
            "description": "Start a worker on one task in its own worktree, branched from your branch's current commit. Returns at once with the worker id and state 'starting', or 'queued' when the open-worker limit is reached.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string", "description": "Short task name (also the tab and branch name)." },
                    "brief": { "type": "string", "description": "Complete, self-contained instructions. The worker sees nothing else." },
                    "model": { "type": "string", "description": "Optional model for this worker; omit for the default." },
                    "files": { "type": "array", "items": { "type": "string" }, "description": "Files or folders (globs allowed) this worker owns. It waits while another open worker owns an overlapping path." },
                    "after": { "type": "array", "items": { "type": "string" }, "description": "Worker ids that must be merged before this one starts; it then branches from a commit that has their work." }
                },
                "required": ["title", "brief"]
            }
        },
        {
            "name": "list_workers",
            "description": "Every worker with its state (queued, starting, working, needs-input, done, exited, error, merged, discarded), branch, worktree, change summary and the open/queued counts against the limit.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "wait_for_workers",
            "description": "Block until one of the given workers (default: all open ones) is done, needs input, exited or failed, or until the timeout. Returns the same report as list_workers.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "ids": { "type": "array", "items": { "type": "string" } },
                    "timeout_sec": { "type": "integer", "minimum": 5, "maximum": WAIT_MAX_SECS, "default": WAIT_DEFAULT_SECS }
                }
            }
        },
        {
            "name": "finish_worker",
            "description": "Close a worker and free its slot. 'merge' commits anything left uncommitted, then squash-merges the worker's branch into yours; 'discard' deletes its worktree and branch. A refused merge (conflict, dirty branch) leaves the worker open and says why.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "action": { "type": "string", "enum": ["merge", "discard"] },
                    "message": { "type": "string", "description": "Squash commit message; defaults to the worker's title." }
                },
                "required": ["id", "action"]
            }
        },
        {
            "name": "wait_for_plans",
            "description": "Block until every plan drafter has finished, then return their plans (and stop the drafters), or report progress at the timeout.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "timeout_sec": { "type": "integer", "minimum": 5, "maximum": WAIT_MAX_SECS, "default": WAIT_DEFAULT_SECS }
                }
            }
        },
        {
            "name": "submit_plan",
            "description": "Record the final plan (shown to the user and kept for a restarted planner). Stops drafters still running.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "plan": { "type": "string", "description": "The final plan: tasks, owned files, order." },
                    "choice": { "type": "string", "description": "Which draft it is based on: A, B, or combined." }
                },
                "required": ["plan"]
            }
        },
        {
            "name": "finish",
            "description": "End the run after QA (or without it): merge the chosen QA session into your branch, commit any leftovers, stop every session including this one, and hand the user the branch and a summary. Refused while a worker is open or queued.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "qa_winner": { "type": "string", "description": "qa1, qa2 or none." },
                    "summary": { "type": "string", "description": "What was built, for the user. Replaces the start_qa summary when given." }
                },
                "required": ["qa_winner"]
            }
        },
        {
            "name": "start_qa",
            "description": "When all work is merged: start two Claude QA sessions that independently review, test and fix your branch, using the project's skills when it has them. Refused while any worker is open or queued.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "summary": { "type": "string", "description": "What was built and what QA should focus on." }
                },
                "required": ["summary"]
            }
        }
    ])
}

/// How long to wait for the frontend before answering with an error.
pub(crate) fn relay_timeout(call: &ToolCall) -> Duration {
    match call.tool.as_str() {
        // Margin for the work after the wait: collecting plans stops the
        // drafters and deletes their worktrees.
        "wait_for_workers" | "wait_for_plans" => Duration::from_secs(wait_secs(&call.args) + 30),
        // Commits (running the repo's hooks), merges and worktree removal.
        "finish_worker" | "submit_plan" | "finish" => SLOW_RELAY_TIMEOUT,
        _ => RELAY_TIMEOUT,
    }
}

/// `timeout_sec` exactly as the frontend reads it (`waitSecs` in
/// orchestrator.ts): a finite number or numeric string, rounded and clamped;
/// anything else is the default.
fn wait_secs(args: &Value) -> u64 {
    let v = args.get("timeout_sec");
    let n = v
        .and_then(Value::as_f64)
        .or_else(|| v.and_then(Value::as_str).and_then(|s| s.trim().parse::<f64>().ok()))
        .filter(|n| n.is_finite());
    match n {
        Some(n) => (n.round().max(0.0) as u64).clamp(5, WAIT_MAX_SECS),
        None => WAIT_DEFAULT_SECS,
    }
}

/// Pure request handling: auth, then JSON-RPC. Unknown terminal 404, wrong
/// or missing bearer token 403, non-POST 405, unparsable body 400.
pub(crate) fn handle(reg: &Registry, method: &str, url: &str, auth: Option<&str>, body: &str) -> Outcome {
    let Some(terminal_id) = crate::question_hook::query_param(url, "terminal") else {
        return Outcome::Reply(404, None);
    };
    let Some(planner) = reg.planners.get(terminal_id) else {
        return Outcome::Reply(404, None);
    };
    let given = auth.and_then(|a| a.strip_prefix("Bearer ")).unwrap_or("");
    if !crate::question_hook::token_matches(&planner.token, given) {
        return Outcome::Reply(403, None);
    }
    if method != "POST" {
        return Outcome::Reply(405, None);
    }
    let msg: Value = match serde_json::from_str(body) {
        Ok(v @ Value::Object(_)) => v,
        _ => return Outcome::Reply(400, Some(rpc_error(&Value::Null, -32700, "Parse error"))),
    };
    let Some(method) = msg.get("method").and_then(Value::as_str) else {
        return Outcome::Reply(202, None); // a client response: nothing to answer
    };
    let id = match msg.get("id") {
        Some(id) if !id.is_null() => id.clone(),
        _ => return Outcome::Reply(202, None), // notification
    };
    let params = msg.get("params").cloned().unwrap_or(Value::Null);
    let result = match method {
        "initialize" => {
            let version = params.get("protocolVersion").and_then(Value::as_str).unwrap_or(DEFAULT_PROTOCOL);
            rpc_result(&id, json!({
                "protocolVersion": version,
                "capabilities": { "tools": {} },
                "serverInfo": { "name": SERVER_NAME, "version": env!("CARGO_PKG_VERSION") },
                "instructions": INSTRUCTIONS,
            }))
        }
        "ping" => rpc_result(&id, json!({})),
        "tools/list" => rpc_result(&id, json!({ "tools": tools() })),
        "tools/call" => {
            let tool = params.get("name").and_then(Value::as_str).unwrap_or("");
            if !TOOL_NAMES.contains(&tool) {
                return Outcome::Reply(200, Some(rpc_error(&id, -32602, &format!("Unknown tool: {tool}"))));
            }
            let args = match params.get("arguments") {
                Some(a @ Value::Object(_)) => a.clone(),
                _ => json!({}),
            };
            return Outcome::Relay {
                rpc_id: id,
                call: ToolCall {
                    terminal_id: terminal_id.to_string(),
                    orchestration_id: planner.orchestration_id.clone(),
                    tool: tool.to_string(),
                    args,
                },
            };
        }
        _ => rpc_error(&id, -32601, &format!("Method not found: {method}")),
    };
    Outcome::Reply(200, Some(result))
}

fn registry() -> MutexGuard<'static, Registry> {
    static REG: OnceLock<Mutex<Registry>> = OnceLock::new();
    REG.get_or_init(Default::default).lock().unwrap_or_else(|p| p.into_inner())
}

type Pending = HashMap<String, mpsc::Sender<(bool, String)>>;

fn pending() -> MutexGuard<'static, Pending> {
    static PENDING: OnceLock<Mutex<Pending>> = OnceLock::new();
    PENDING.get_or_init(Default::default).lock().unwrap_or_else(|p| p.into_inner())
}

/// Deliver the frontend's answer to a waiting relay. False when the call
/// already timed out (or never existed).
pub(crate) fn reply(call_id: &str, ok: bool, text: String) -> bool {
    match pending().remove(call_id) {
        Some(tx) => tx.send((ok, text)).is_ok(),
        None => false,
    }
}

/// Receiver entry point. Runs on its own thread (see `otel_receiver`): a
/// relay blocks until the frontend answers or `relay_timeout` passes.
pub fn serve(app: &tauri::AppHandle, method: &str, url: &str, auth: Option<&str>, body: &str) -> (u16, Option<String>) {
    let outcome = handle(&registry(), method, url, auth, body);
    let (rpc_id, call) = match outcome {
        Outcome::Reply(status, body) => return (status, body.map(|b| b.to_string())),
        Outcome::Relay { rpc_id, call } => (rpc_id, call),
    };
    let call_id = uuid::Uuid::new_v4().to_string();
    let (tx, rx) = mpsc::channel();
    {
        let mut p = pending();
        if p.len() >= MAX_PENDING {
            let busy = tool_result(&rpc_id, false, "Too many tool calls are waiting on Agentrium. Try again shortly.");
            return (200, Some(busy.to_string()));
        }
        p.insert(call_id.clone(), tx);
    }
    use tauri::Emitter;
    let payload = json!({
        "call_id": call_id,
        "terminal_id": call.terminal_id,
        "orchestration_id": call.orchestration_id,
        "tool": call.tool,
        "args": call.args,
    });
    if let Err(e) = app.emit("orchestrator-call", payload) {
        pending().remove(&call_id);
        crate::error_reporter::report_bg("orchestrator_emit", format!("Failed to emit orchestrator-call: {e}"));
        return (200, Some(tool_result(&rpc_id, false, "Agentrium could not reach its window.").to_string()));
    }
    let (ok, text) = rx.recv_timeout(relay_timeout(&call)).unwrap_or_else(|_| {
        (false, "Agentrium did not answer in time. Is the app window still open?".to_string())
    });
    pending().remove(&call_id);
    (200, Some(tool_result(&rpc_id, ok, &text).to_string()))
}

/// The document passed through `--mcp-config`.
pub fn mcp_config_json(port: u16, terminal_id: &str, token: &str) -> Value {
    json!({
        "mcpServers": {
            SERVER_NAME: {
                "type": "http",
                "url": format!("http://127.0.0.1:{port}{ROUTE}?terminal={terminal_id}"),
                "headers": { "Authorization": format!("Bearer {token}") },
                "timeout": CLAUDE_TOOL_TIMEOUT_MS,
            }
        }
    })
}

/// Revokes a planner on drop unless `disarm`ed, so a spawn that fails after
/// `prepare` leaves no token or file behind.
pub struct PlannerGuard {
    terminal_id: Option<String>,
}

impl PlannerGuard {
    pub fn disarm(mut self) {
        self.terminal_id = None;
    }
}

impl Drop for PlannerGuard {
    fn drop(&mut self) {
        if let Some(id) = self.terminal_id.take() {
            revoke(&id);
        }
    }
}

/// Register `terminal_id` as the planner of `orchestration_id`, write its MCP
/// config and return the argv to append plus a revoke guard. `None` starts
/// the terminal without orchestration tools (file not writable, or a path
/// that would not reach Claude unchanged through the spawn shell).
pub fn prepare(terminal_id: &str, orchestration_id: &str, port: u16) -> Option<(Vec<String>, PlannerGuard)> {
    let dir = match crate::question_hook::settings_dir() {
        Ok(d) => d,
        Err(e) => {
            crate::question_hook::report_once("orchestrator_dir", e);
            return None;
        }
    };
    prepare_in(&dir, terminal_id, orchestration_id, port, cfg!(target_os = "windows"))
}

pub(crate) fn prepare_in(
    dir: &Path,
    terminal_id: &str,
    orchestration_id: &str,
    port: u16,
    windows: bool,
) -> Option<(Vec<String>, PlannerGuard)> {
    // One live planner per orchestration: a fork or handoff that copied the
    // planner's task must not get a second set of tools. A replaced or exited
    // planner is revoked first (close / process exit), so restarts pass.
    if registry().plans(orchestration_id) {
        return None;
    }
    let token = registry().issue(terminal_id, orchestration_id);
    let guard = PlannerGuard { terminal_id: Some(terminal_id.to_string()) };
    let text = mcp_config_json(port, terminal_id, &token).to_string();
    let path = match crate::question_hook::write_settings_file_in(dir, &text) {
        Ok(p) => p,
        Err(e) => {
            crate::question_hook::report_once("orchestrator_config_write", e);
            return None; // guard drops: token revoked
        }
    };
    if let Some(p) = registry().planners.get_mut(terminal_id) {
        p.config_path = Some(path.clone());
    }
    let arg = format!("--mcp-config={}", path.to_string_lossy());
    let safe = if windows {
        crate::terminal::is_cmd_safe(&arg)
    } else {
        crate::terminal::is_posix_quote_safe(&arg)
    };
    if !safe {
        crate::question_hook::report_once("orchestrator_unsafe_path", "MCP config path is not shell-safe".to_string());
        return None; // guard drops: token revoked, file deleted
    }
    Some((vec![arg, format!("--allowedTools=mcp__{SERVER_NAME}")], guard))
}

/// Forget a planner and delete its config file (terminal closed or exited).
pub fn revoke(terminal_id: &str) {
    if let Some(p) = registry().revoke(terminal_id) {
        let _ = std::fs::remove_file(p); // best effort: the age sweep removes leftovers
    }
}

/// Revoke every planner (app shutdown).
pub fn revoke_all() {
    let paths: Vec<PathBuf> = registry().planners.drain().filter_map(|(_, p)| p.config_path).collect();
    for p in paths {
        let _ = std::fs::remove_file(p); // best effort, as in `revoke`
    }
}

#[command]
pub async fn orchestrator_reply(call_id: String, ok: bool, text: String) -> Result<bool, String> {
    wrap_cmd("orchestrator_reply", async move { Ok(reply(&call_id, ok, text)) }).await
}

// ---------------------------------------------------------------------------
// Project skills (QA brief)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ProjectSkill {
    pub name: String,
    pub description: String,
}

const MAX_SKILLS: usize = 40;
const MAX_SKILL_DESCRIPTION: usize = 240;

/// `name` and `description` from a SKILL.md YAML frontmatter (single-line
/// values only; a folded description keeps its first line).
pub(crate) fn parse_skill_frontmatter(text: &str) -> Option<ProjectSkill> {
    let mut lines = text.lines();
    if lines.next()?.trim() != "---" {
        return None;
    }
    let (mut name, mut description) = (None, None);
    for line in lines {
        if line.trim() == "---" {
            break;
        }
        let value = |v: &str| v.trim().trim_matches(['"', '\'']).to_string();
        if let Some(v) = line.strip_prefix("name:") {
            name = Some(value(v));
        } else if let Some(v) = line.strip_prefix("description:") {
            description = Some(value(v));
        }
    }
    let name = name.filter(|n| !n.is_empty())?;
    let mut description = description.unwrap_or_default();
    if let Some((i, _)) = description.char_indices().nth(MAX_SKILL_DESCRIPTION) {
        description.truncate(i);
        description.push('…');
    }
    Some(ProjectSkill { name, description })
}

/// Skills under `<dir>/.claude/skills/*/SKILL.md`, sorted by name.
pub(crate) fn skills_in(dir: &Path) -> Vec<ProjectSkill> {
    let Ok(entries) = std::fs::read_dir(dir.join(".claude").join("skills")) else {
        return Vec::new();
    };
    let mut out: Vec<ProjectSkill> = entries
        .flatten()
        .filter_map(|e| std::fs::read_to_string(e.path().join("SKILL.md")).ok())
        .filter_map(|t| parse_skill_frontmatter(&t))
        .collect();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out.truncate(MAX_SKILLS);
    out
}

/// Project skills for a QA brief: the worktree's own, else the main
/// checkout's (an untracked `.claude/skills` is not in a worktree).
#[command]
pub async fn list_project_skills(worktree_path: String, repo_path: String) -> Result<Vec<ProjectSkill>, String> {
    wrap_cmd("list_project_skills", async move {
        let found = skills_in(&crate::tasks::native_path(&worktree_path));
        Ok(if found.is_empty() { skills_in(&crate::tasks::native_path(&repo_path)) } else { found })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reg_with(id: &str) -> (Registry, String) {
        let mut reg = Registry::default();
        let token = reg.issue(id, "orch-1");
        (reg, token)
    }

    fn post(reg: &Registry, token: &str, body: Value) -> Outcome {
        let auth = format!("Bearer {token}");
        handle(reg, "POST", "/mcp?terminal=T1", Some(&auth), &body.to_string())
    }

    fn reply_body(o: Outcome) -> Value {
        match o {
            Outcome::Reply(200, Some(b)) => b,
            other => panic!("expected 200 with body, got {other:?}"),
        }
    }

    #[test]
    fn initialize_echoes_version_and_carries_instructions() {
        let (reg, token) = reg_with("T1");
        let b = reply_body(post(&reg, &token, json!({
            "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": { "protocolVersion": "2099-01-01", "capabilities": {} }
        })));
        assert_eq!(b["id"], 1);
        assert_eq!(b["result"]["protocolVersion"], "2099-01-01");
        assert!(b["result"]["capabilities"]["tools"].is_object());
        assert!(b["result"]["instructions"].as_str().unwrap().contains("planner"));
    }

    #[test]
    fn tools_list_names_every_relayed_tool() {
        let (reg, token) = reg_with("T1");
        let b = reply_body(post(&reg, &token, json!({ "jsonrpc": "2.0", "id": "a", "method": "tools/list" })));
        let names: Vec<&str> = b["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert_eq!(names, TOOL_NAMES.to_vec());
    }

    #[test]
    fn tools_call_relays_with_orchestration_and_args() {
        let (reg, token) = reg_with("T1");
        let o = post(&reg, &token, json!({
            "jsonrpc": "2.0", "id": 7, "method": "tools/call",
            "params": { "name": "spawn_worker", "arguments": { "title": "A", "brief": "B" } }
        }));
        assert_eq!(o, Outcome::Relay {
            rpc_id: json!(7),
            call: ToolCall {
                terminal_id: "T1".into(), orchestration_id: "orch-1".into(),
                tool: "spawn_worker".into(), args: json!({ "title": "A", "brief": "B" }),
            },
        });
    }

    #[test]
    fn unknown_tool_is_an_rpc_error_not_a_relay() {
        let (reg, token) = reg_with("T1");
        let b = reply_body(post(&reg, &token, json!({
            "jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": { "name": "rm_rf", "arguments": {} }
        })));
        assert_eq!(b["error"]["code"], -32602);
    }

    #[test]
    fn auth_and_transport_failures() {
        let (reg, token) = reg_with("T1");
        let body = json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" }).to_string();
        let bearer = format!("Bearer {token}");
        assert_eq!(handle(&reg, "POST", "/mcp?terminal=NOPE", Some(&bearer), &body), Outcome::Reply(404, None));
        assert_eq!(handle(&reg, "POST", "/mcp", Some(&bearer), &body), Outcome::Reply(404, None));
        assert_eq!(handle(&reg, "POST", "/mcp?terminal=T1", Some("Bearer wrong"), &body), Outcome::Reply(403, None));
        assert_eq!(handle(&reg, "POST", "/mcp?terminal=T1", None, &body), Outcome::Reply(403, None));
        assert_eq!(handle(&reg, "GET", "/mcp?terminal=T1", Some(&bearer), ""), Outcome::Reply(405, None));
        assert!(matches!(handle(&reg, "POST", "/mcp?terminal=T1", Some(&bearer), "not json"), Outcome::Reply(400, _)));
        assert!(matches!(handle(&reg, "POST", "/mcp?terminal=T1", Some(&bearer), "[]"), Outcome::Reply(400, _)));
    }

    #[test]
    fn notifications_and_client_responses_get_202() {
        let (reg, token) = reg_with("T1");
        assert_eq!(post(&reg, &token, json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })), Outcome::Reply(202, None));
        assert_eq!(post(&reg, &token, json!({ "jsonrpc": "2.0", "id": 3, "result": {} })), Outcome::Reply(202, None));
    }

    #[test]
    fn wait_timeout_is_clamped_and_padded() {
        let call = |tool: &str, args: Value| ToolCall {
            terminal_id: "T".into(), orchestration_id: "o".into(), tool: tool.into(), args,
        };
        assert_eq!(relay_timeout(&call("spawn_worker", json!({}))), RELAY_TIMEOUT);
        assert_eq!(relay_timeout(&call("wait_for_workers", json!({}))), Duration::from_secs(90));
        assert_eq!(relay_timeout(&call("wait_for_plans", json!({ "timeout_sec": 9999 }))), Duration::from_secs(150));
        assert_eq!(relay_timeout(&call("wait_for_workers", json!({ "timeout_sec": 1 }))), Duration::from_secs(35));
        assert!(Duration::from_millis(CLAUDE_TOOL_TIMEOUT_MS) > Duration::from_secs(150));
        // Strings and floats count, as in the frontend's waitSecs.
        assert_eq!(relay_timeout(&call("wait_for_workers", json!({ "timeout_sec": "120" }))), Duration::from_secs(150));
        assert_eq!(relay_timeout(&call("wait_for_workers", json!({ "timeout_sec": 7.6 }))), Duration::from_secs(38));
        assert_eq!(relay_timeout(&call("wait_for_workers", json!({ "timeout_sec": "soon" }))), Duration::from_secs(90));
        assert_eq!(relay_timeout(&call("finish_worker", json!({}))), SLOW_RELAY_TIMEOUT);
        assert!(Duration::from_millis(CLAUDE_TOOL_TIMEOUT_MS) > SLOW_RELAY_TIMEOUT);
    }

    #[test]
    fn reply_reaches_a_pending_call_once() {
        let (tx, rx) = mpsc::channel();
        pending().insert("call-x".into(), tx);
        assert!(reply("call-x", true, "hi".into()));
        assert_eq!(rx.recv().unwrap(), (true, "hi".to_string()));
        assert!(!reply("call-x", true, "again".into()));
    }

    #[test]
    fn prepare_writes_config_and_equals_form_args() {
        let dir = std::env::temp_dir().join(format!("orch-test-{}", uuid::Uuid::new_v4()));
        let (args, guard) = prepare_in(&dir, "T-prep", "orch-9", 4321, cfg!(windows)).expect("prepared");
        assert!(args[0].starts_with("--mcp-config="));
        assert_eq!(args[1], "--allowedTools=mcp__agentrium");
        let path = PathBuf::from(args[0].trim_start_matches("--mcp-config="));
        let cfg: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let server = &cfg["mcpServers"]["agentrium"];
        assert_eq!(server["url"], "http://127.0.0.1:4321/mcp?terminal=T-prep");
        let token = registry().planners.get("T-prep").unwrap().token.clone();
        assert_eq!(server["headers"]["Authorization"], format!("Bearer {token}"));
        // A second session for the same orchestration (a fork) gets no tools.
        assert!(prepare_in(&dir, "T-fork", "orch-9", 4321, cfg!(windows)).is_none());
        assert!(registry().planners.get("T-fork").is_none());
        guard.disarm();
        revoke("T-prep");
        assert!(!path.exists());
        assert!(registry().planners.get("T-prep").is_none());
        // Once the first is gone, a replacement planner is allowed.
        let (_, again) = prepare_in(&dir, "T-next", "orch-9", 4321, cfg!(windows)).expect("replacement");
        again.disarm();
        revoke("T-next");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn unsafe_config_path_skips_and_revokes() {
        // `%` is a legal file name character but never cmd-safe.
        let dir = std::env::temp_dir().join(format!("orch%{}", uuid::Uuid::new_v4()));
        assert!(prepare_in(&dir, "T-unsafe", "o", 1, true).is_none());
        assert!(registry().planners.get("T-unsafe").is_none());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn skill_frontmatter_parsing() {
        let s = parse_skill_frontmatter("---\nname: verify\ndescription: \"Run the checks\"\n---\n# Body").unwrap();
        assert_eq!(s, ProjectSkill { name: "verify".into(), description: "Run the checks".into() });
        assert!(parse_skill_frontmatter("# no frontmatter").is_none());
        assert!(parse_skill_frontmatter("---\ndescription: x\n---").is_none());
        let long = format!("---\nname: n\ndescription: {}\n---", "x".repeat(500));
        assert_eq!(parse_skill_frontmatter(&long).unwrap().description.chars().count(), MAX_SKILL_DESCRIPTION + 1);
    }

    #[test]
    fn skills_in_reads_skill_folders() {
        let dir = std::env::temp_dir().join(format!("orch-skills-{}", uuid::Uuid::new_v4()));
        for (folder, name) in [("b", "beta"), ("a", "alpha")] {
            let d = dir.join(".claude").join("skills").join(folder);
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join("SKILL.md"), format!("---\nname: {name}\ndescription: d\n---\n")).unwrap();
        }
        std::fs::create_dir_all(dir.join(".claude").join("skills").join("empty")).unwrap();
        let names: Vec<String> = skills_in(&dir).into_iter().map(|s| s.name).collect();
        assert_eq!(names, vec!["alpha", "beta"]);
        assert!(skills_in(&dir.join("missing")).is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }
}
