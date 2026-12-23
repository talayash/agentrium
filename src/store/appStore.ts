import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { invoke } from '@tauri-apps/api/core';
import type { TerminalThemeName } from '../lib/terminalThemes';
import type { ViewMode } from '../lib/viewMode';
import { MAX_GRID_TERMINALS } from '../lib/gridEmptyCells';
import { addPin, removePin, togglePin } from '../lib/pinnedTabs';
import type { AgentKind, BuiltinAgentKind } from '../lib/agents';
import type { ClaudeWindowSetting } from '../lib/contextMeter';
import type { CredentialBinding } from '../lib/credentials';
import type { LearnLevel } from '../lib/learn';
import type { NewTerminalIsolation } from '../lib/tasks';
import { DEFAULT_PR_BODY_TEMPLATE, type PrMethodPreference } from '../lib/pullRequests';

export type TerminalCursorStyle = 'bar' | 'block' | 'underline';
export type TerminalScrollbarMode = 'auto-hide' | 'always' | 'hidden';
export const TERMINAL_SCROLLBACK_PRESETS = [1000, 10000, 50000, 100000] as const;
// Stack JetBrains Mono first (kept for users who have it) → Cascadia Code
// (ships with modern Windows / VS Code) → Consolas (always installed on
// Windows). Without this, Windows users silently fell back to Courier New.
export const DEFAULT_TERMINAL_FONT_FAMILY = '"JetBrains Mono", "Cascadia Code", "Cascadia Mono", Consolas, "Fira Code", monospace';
export const DEFAULT_TERMINAL_FONT_SIZE = 14;

// IntelliJ overhaul (v1.22.0) - appearance + behavior settings.
export type UiDensity = 'compact' | 'comfortable' | 'spacious';
export type TabHeight = 'small' | 'medium' | 'large';
/** Which navigator the unified sidebar shows (Apple/Xcode-style single column). */
export type SidebarNav = 'sessions' | 'files' | 'history';
export type ThemeMode = 'dark' | 'light' | 'auto';
export type AutoStageMode = 'none' | 'tracked' | 'all';
export type MergeStrategy = 'merge' | 'rebase' | 'ff-only';
export type SessionFilter = 'all' | 'tasks';
export const DEFAULT_ACCENT_COLOR = '#007AFF'; // Apple system blue (vibrant, light-mode)

/** Sentinel for openProfileModal: open the focused editor in CREATE mode
 *  (blank profile, no manage list). Never collides with real uuid ids. */
export const NEW_PROFILE_ID = '__new__';
export const DEFAULT_UI_FONT_SCALE = 1.0;
export const DEFAULT_EDITOR_FONT_FAMILY = '"JetBrains Mono", "Cascadia Code", Consolas, monospace';

export type GridLayout = '1x1' | '1x2' | '2x1' | '2x2' | '1x3' | '3x1' | '2x3' | '3x2' | '2x4' | '4x2';

export type SplitOrientation = 'horizontal' | 'vertical';

/** Path of the single Orchestrations view tab. */
export const ORCHESTRATIONS_TAB = 'orchestrations:';

export interface FileTabState {
  path: string;
  content: string;
  original: string;
  loading: boolean;
  saving: boolean;
  error: string | null;
  // 'edit' → plain Monaco editor. 'diff' → Monaco DiffEditor showing HEAD vs working copy.
  // 'preview' → rendered Markdown (read-only view of `content`, Markdown files only).
  // 'race' → not a file: the Race compare view for race `path` = race:<id>
  // (`content` holds the tab title). Never read from or written to disk.
  /** 'race' and 'orchestrations' are view tabs, not files. */
  mode: 'edit' | 'diff' | 'preview' | 'race' | 'orchestrations';
  // HEAD version, used as the "original" side in diff mode. Empty string for
  // new/untracked files. Always present so the user can toggle into diff mode.
  headContent: string;
  // Repo context for re-fetching HEAD (mode switches, reloads).
  repoRoot: string | null;
  relativePath: string | null;
}

export interface EditorNavigationTarget {
  path: string;
  line: number;
  column: number;
  requestId: number;
}

interface AppState {
  sidebarOpen: boolean;
  sidebarCollapsed: boolean;  // widths driven by --w-rail / --w-panel tokens
  sidebarWidth: number;
  hintsOpen: boolean;
  changesOpen: boolean;
  settingsOpen: boolean;
  profileModalOpen: boolean;
  editingProfileId: string | null;
  newTerminalModalOpen: boolean;
  workspaceModalOpen: boolean;
  worktreeModalOpen: boolean;
  worktreeModalRepoPath: string | null;
  pushModalOpen: boolean;
  pushModalRepoPath: string | null;
  defaultClaudeArgs: string[];
  /**
   * Per-agent default arguments, pre-filled in the New Terminal args
   * textarea when creating a terminal for that agent. Kept alongside
   * `defaultClaudeArgs` for back-compat: `defaultAgentArgs.claude` is the
   * source of truth, `defaultClaudeArgs` is a mirror that stays in sync via
   * setDefaultClaudeArgs. Codex/Cursor/Antigravity defaults start empty
   * and can be edited in Settings (planned) or inline in the modal.
   */
  defaultAgentArgs: Record<BuiltinAgentKind, string[]>;
  setDefaultAgentArgs: (agent: BuiltinAgentKind, args: string[]) => void;
  notifyOnFinish: boolean;
  /** Count of terminal-finished events fired while the app was hidden and not
   *  yet acknowledged by the user. Renders the accent dot on the status-bar bell. */
  unreadNotificationCount: number;
  incrementUnreadNotifications: () => void;
  clearUnreadNotifications: () => void;
  /** Label of the currently-busy global activity (LSP starting, git fetch/pull),
   *  or null. Drives the 2px ProgressStripe above the status bar. Ephemeral -
   *  never persisted. */
  globalBusy: string | null;
  setGlobalBusy: (label: string | null) => void;
  restoreSession: boolean;
  recordSessionLogs: boolean;
  telemetryEnabled: boolean;
  errorReportingEnabled: boolean;
  // Master switch for language-server features (diagnostics squiggles).
  lspEnabled: boolean;
  learnEnabled: boolean;
  learnLevel: LearnLevel;
  learnOpen: boolean;
  setLspEnabled: (v: boolean) => void;
  // Per-session OTel cost/token tracking (distinct from the analytics heartbeat
  // `telemetryEnabled`, which reports to ct-analytics). This is local only.
  costTrackingEnabled: boolean;
  // Per-session budget ceiling in USD; 0 = no cap. Used by Task 11.
  sessionBudgetUsd: number;
  setCostTrackingEnabled: (v: boolean) => void;
  /** View mode new sessions start in. Restored sessions keep their own saved
   *  mode and ignore this. */
  defaultViewMode: ViewMode;
  setDefaultViewMode: (m: ViewMode) => void;
  setSessionBudgetUsd: (v: number) => void;
  showGitPanel: boolean;
  showFileTree: boolean;

  // Terminal appearance (issue #21)
  terminalFontFamily: string;
  terminalFontSize: number;
  terminalLineHeight: number;
  terminalCursorStyle: TerminalCursorStyle;
  terminalCursorBlink: boolean;
  terminalScrollback: number;
  terminalTheme: TerminalThemeName;
  terminalScrollbarMode: TerminalScrollbarMode;
  /** Unicode 6 cell widths (emoji = 1 column) instead of the Unicode 11 default. */
  terminalLegacyUnicodeWidths: boolean;

  // Appearance & Behavior (NEW v1.22.0)
  themeMode: ThemeMode;
  uiDensity: UiDensity;
  /** Editor/terminal tab strip height. IntelliJ New UI offers Small/Medium/
   *  Large; we mirror those (24/28/32px). Consumed via --h-tab CSS var
   *  written by accentTheme.applyTabHeight(). */
  tabHeight: TabHeight;
  /** When true, folder icons in the file tree get per-name color variants
   *  (material-icon-theme). Default is uniform yellow (matches sketch). */
  colorfulFolderIcons: boolean;
  accentColorHex: string;
  uiFontScale: number;
  uiReduceMotion: boolean;
  // True once the user has explicitly toggled "Reduce motion" in Settings. Until
  // then we follow the OS prefers-reduced-motion setting (WCAG 2.2 SC 2.3.3).
  uiReduceMotionUserSet: boolean;
  // Minimal-UI / chrome toggles (P1-3) - let users strip non-essential chrome.
  showStatusBar: boolean;
  showTabActivity: boolean;
  /** Feature flag: context window meter in the session strip and sidebar cards. Default on. */
  contextMeterEnabled: boolean;
  /** Claude context window for the meter: 'auto' detects it, else a fixed size. */
  claudeContextWindow: ClaudeWindowSetting;
  /** Account usage limits in the status bar, and the "At usage limit" list. Default on. */
  usageLimitsEnabled: boolean;
  /** Opt-in: read Claude's quota by wrapping its status line. New sessions only. */
  claudeQuotaEnabled: boolean;
  compactTitleBar: boolean;
  notificationSoundEnabled: boolean;
  /** Repeat the attention sound every few seconds until the session is viewed. Off = one sound per alert. */
  notificationSoundRepeat: boolean;
  dndEnabled: boolean;
  dndStart: string;
  dndEnd: string;
  sessionAutoSaveIntervalSec: number;
  confirmOnAppClose: boolean;

  // Editor (NEW v1.22.0) - Monaco
  editorTabSize: number;
  editorRenderWhitespace: boolean;
  editorWordWrap: boolean;
  editorMinimap: boolean;
  editorAutoSaveOnBlur: boolean;
  editorFontFamily: string;
  editorFontSize: number;
  editorLineHeight: number;

  // Terminal behavior (NEW v1.22.0)
  terminalShellPathOverride: string;
  terminalCopyOnSelect: boolean;
  terminalPasteShortcut: 'ctrl+v' | 'ctrl+shift+v';

  // VCS (NEW v1.22.0)
  vcsCommitMessageTemplate: string;
  vcsDefaultAutoStage: AutoStageMode;
  vcsDefaultMergeStrategy: MergeStrategy;
  // New Task flow (Settings > Git)
  newTerminalIsolation: NewTerminalIsolation;
  /** Managed folder for task worktrees; '' = <repo-parent>/.agentrium-worktrees. */
  taskWorktreeRoot: string;
  /** Per-repo allow-list of gitignored files copied into new task worktrees.
   *  Missing key = DEFAULT_SETUP_FILES. */
  taskSetupFiles: Record<string, string[]>;
  // Create Pull Request (Settings > Git)
  prMethod: PrMethodPreference;
  prDraftByDefault: boolean;
  autoCleanupMergedPrs: boolean;
  setAutoCleanupMergedPrs: (on: boolean) => void;
  /** Supports {title}, {summary}, {files}, {commits}. */
  prBodyTemplate: string;
  createPrModalOpen: boolean;
  createPrRepoPath: string | null;
  createPrTerminalId: string | null;
  /** Source session of the open "Fix with agent" (CI repair) dialog. */
  ciRepairTerminalId: string | null;
  /** Appended to the prefilled PR body (Race mode's "Raced against" table). */
  createPrExtraBody: string | null;
  /** Race mode: per-repo check command (e.g. `npm test`), typed by the user. */
  raceCheckCommands: Record<string, string>;
  /** Race mode: per-contender check timeout in minutes. */
  raceCheckTimeoutMin: number;
  newRaceModalOpen: boolean;
  newRaceRepoPath: string | null;
  /** Prompt carried over from the New Task modal's Race toggle. */
  newRacePrompt: string | null;
  /** Orchestrate mode: the New Orchestration dialog. */
  orchestrateModalOpen: boolean;
  /** Orchestration shown in the Orchestrations tab. */
  selectedOrchestrationId: string | null;
  /** Race whose Pick winner / Abandon dialog is open. */
  decideRaceId: string | null;
  decideRaceMode: 'decide' | 'abandon';
  newTaskModalOpen: boolean;
  newTaskRepoPath: string | null;
  finishTaskTerminalId: string | null;
  /** Close the terminal after the finish dialog completes (close-triggered). */
  finishTaskCloseAfter: boolean;
  sessionFilter: SessionFilter;
  vcsChangelistsConfirmDelete: boolean;
  /** Ask before closing a single session (card X, header button, Ctrl+W). */
  confirmCloseSession: boolean;

  // Claude Code defaults (NEW v1.22.0).
  // Any alias from `CLAUDE_MODELS` (opus, sonnet, haiku, fable, sonnet[1m],
  // etc.) or null for no preference. Left as `string | null` so the array
  // in claudeModels.ts stays the single source of truth and this doesn't
  // need editing every time a new alias lands.
  claudeDefaultModel: string | null;
  claudeBinaryPathOverride: string;

  // Changes panel
  changesRefreshTrigger: number;

  // Shared repo selection - file changes panel pins a repo, file tree follows it
  pinnedRepoPath: string | null;

  // File tabs (Monaco editor tabs living next to terminal tabs)
  openFiles: FileTabState[];
  activeFilePath: string | null;
  editorNavigationTarget: EditorNavigationTarget | null;
  editorNavigationSequence: number;

  // Sidebar layout
  explorerHeightRatio: number; // 0.15..0.85, portion of sidebar height reserved for Explorer
  toolsCollapsed: boolean; // sidebar footer (Workspaces/Snippets/etc.) - collapsed gives Explorer more height
  // Persistent collapse state for the two stacked sidebar sections.
  sessionsCollapsed: boolean;
  explorerCollapsed: boolean;
  // Active navigator in the unified sidebar (sessions = open terminals as
  // cards, files = explorer tree, history = resumable sessions on disk).
  sidebarNav: SidebarNav;
  // Portion of the (Sessions + Explorer) column reserved for Sessions when
  // both sections are expanded. 0.15..0.85; the rest goes to Explorer.
  sessionsHeightRatio: number;

  // File Changes panel split: Repositories (top) vs Changes (bottom)
  repositoriesHeightRatio: number; // 0.15..0.85

  // Global Search (Ctrl+Shift+F)
  globalSearchOpen: boolean;

  // Grid state
  gridMode: boolean;
  gridTerminalIds: string[];
  gridLayout: GridLayout;
  gridFocusedIndex: number | null;

  // Pinned tabs - persist by id so relaunched sessions stay pinned across app restarts.
  // Terminals themselves are ephemeral; pins are just intent-preserving metadata.
  // Bulk close actions (Close Others, Close All But Pinned) live in the tab
  // context-menu logic, not the store - see Task D.
  pinnedTabIds: string[];
  pinTab: (id: string) => void;
  unpinTab: (id: string) => void;
  toggleTabPin: (id: string) => void;

  // Pinned profiles - float chosen profiles to the top of the New Session
  // list. Persisted by profile id (profiles live in SQLite; the pin is
  // UI-ordering metadata, same idea as pinnedTabIds).
  pinnedProfileIds: string[];
  toggleProfilePin: (id: string) => void;

  // Command Palette (F1)
  commandPaletteOpen: boolean;
  // Frecency: per-action usage so the palette can surface a "Recent" group and
  // rank matches by frequency + recency. Keyed by a stable string (e.g.
  // "cmd:New Terminal", "snippet:<id>", "hint:<command>") - never terminal ids,
  // which are ephemeral and would leak into persisted storage.
  paletteUsage: Record<string, { count: number; lastUsedTs: number }>;

  // Session History (F2)
  sessionHistoryOpen: boolean;

  // Crash Recovery (F3)
  showRestoreBanner: boolean;
  pendingRestoreConfigs: SavedTerminalConfig[] | null;

  // Split Pane (Ctrl+\)
  splitMode: boolean;
  splitTerminalIds: [string, string] | null;
  splitOrientation: SplitOrientation;
  splitRatio: number;

  // Workspaces (F4)
  workspacesOpen: boolean;

  // Snippets (F5)
  snippetsModalOpen: boolean;

  // Claude Config (F6)
  claudeConfigOpen: boolean;

  // Session Timeline (F7)
  sessionTimelineOpen: boolean;

  // Memory Editor (F8)
  memoryEditorOpen: boolean;

  // What's New
  whatsNewOpen: boolean;
  lastSeenVersion: string | null;

  // Paste-as-File drawer
  pasteDrawerOpen: boolean;
  pasteDrawerSeed: { content: string; targetTerminalId: string | null } | null;
  // Paste settings (persisted)
  pasteAutoDetectEnabled: boolean;
  pasteAutoDetectThresholdBytes: number;
  pasteAutoDetectThresholdLines: number;
  pastePromptTemplate: string;
  pasteRetention: 'close' | 'days' | 'forever';
  pasteRetentionDays: number;

  // Prompt Editor (compose a prompt in a popup, inject into the terminal input)
  promptEditorOpen: boolean;
  promptEditorTargetId: string | null;
  // Text captured from the terminal's current input line when the editor was
  // opened, so it can seed/continue an in-progress prompt. Ephemeral.
  promptEditorSeed: string | null;
  // Unsent prompt draft per terminal id. Ephemeral on purpose - terminals
  // don't survive an app restart, so a persisted draft would orphan.
  promptDrafts: Record<string, string>;
  // Whether the Ctrl+Shift+E shortcut opens the Prompt Editor (persisted).
  // The status-bar pencil is always available regardless of this.
  promptEditorShortcutEnabled: boolean;

  toggleSidebar: () => void;
  toggleSidebarCollapse: () => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  setSidebarWidth: (width: number) => void;
  toggleHints: () => void;
  toggleLearn: () => void;
  openLearn: () => void;
  setLearnEnabled: (v: boolean) => void;
  setLearnLevel: (l: LearnLevel) => void;
  toggleChanges: () => void;
  triggerChangesRefresh: () => void;
  openSettings: () => void;
  closeSettings: () => void;
  openProfileModal: (profileId?: string) => void;
  closeProfileModal: () => void;
  openNewTerminalModal: (agent?: AgentKind) => void;
  closeNewTerminalModal: () => void;
  /** Agent to preselect when the New Session modal opens (welcome-screen
   *  agent cards). Cleared on close. */
  newTerminalPreselectedAgent: AgentKind | null;
  openWorkspaceModal: () => void;
  closeWorkspaceModal: () => void;
  openWorktreeModal: (repoPath: string) => void;
  closeWorktreeModal: () => void;
  openPushModal: (repoPath: string) => void;
  closePushModal: () => void;
  openCreatePrModal: (repoPath: string, terminalId: string | null, extraBody?: string | null) => void;
  closeCreatePrModal: () => void;
  openCiRepair: (terminalId: string) => void;
  closeCiRepair: () => void;
  setDefaultClaudeArgs: (args: string[]) => void;
  setNotifyOnFinish: (enabled: boolean) => void;
  setRestoreSession: (enabled: boolean) => void;
  setTelemetryEnabled: (enabled: boolean) => void;
  setRecordSessionLogs: (enabled: boolean) => void;
  setErrorReportingEnabled: (enabled: boolean) => void;
  setShowGitPanel: (enabled: boolean) => void;
  setShowFileTree: (enabled: boolean) => void;

  // Terminal appearance setters (issue #21)
  setTerminalFontFamily: (font: string) => void;
  setTerminalFontSize: (size: number) => void;
  setTerminalLineHeight: (height: number) => void;
  setTerminalCursorStyle: (style: TerminalCursorStyle) => void;
  setTerminalCursorBlink: (enabled: boolean) => void;
  setTerminalScrollback: (lines: number) => void;
  setTerminalTheme: (theme: TerminalThemeName) => void;
  setTerminalScrollbarMode: (mode: TerminalScrollbarMode) => void;
  setTerminalLegacyUnicodeWidths: (enabled: boolean) => void;

  // Appearance & Behavior setters (NEW v1.22.0)
  setThemeMode: (mode: ThemeMode) => void;
  setUiDensity: (density: UiDensity) => void;
  setTabHeight: (h: TabHeight) => void;
  setColorfulFolderIcons: (v: boolean) => void;
  setAccentColorHex: (hex: string) => void;
  setUiFontScale: (scale: number) => void;
  setUiReduceMotion: (enabled: boolean) => void;
  recordPaletteUse: (key: string) => void;
  setShowStatusBar: (v: boolean) => void;
  setShowTabActivity: (v: boolean) => void;
  setContextMeterEnabled: (v: boolean) => void;
  setUsageLimitsEnabled: (v: boolean) => void;
  setClaudeQuotaEnabled: (v: boolean) => void;
  setClaudeContextWindow: (v: ClaudeWindowSetting) => void;
  setCompactTitleBar: (v: boolean) => void;
  setNotificationSoundEnabled: (enabled: boolean) => void;
  setNotificationSoundRepeat: (enabled: boolean) => void;
  setDndEnabled: (enabled: boolean) => void;
  setDndStart: (hhmm: string) => void;
  setDndEnd: (hhmm: string) => void;
  setSessionAutoSaveIntervalSec: (sec: number) => void;
  setConfirmOnAppClose: (enabled: boolean) => void;

  // Editor setters (NEW v1.22.0)
  setEditorTabSize: (size: number) => void;
  setEditorRenderWhitespace: (enabled: boolean) => void;
  setEditorWordWrap: (enabled: boolean) => void;
  setEditorMinimap: (enabled: boolean) => void;
  setEditorAutoSaveOnBlur: (enabled: boolean) => void;
  setEditorFontFamily: (family: string) => void;
  setEditorFontSize: (size: number) => void;
  setEditorLineHeight: (height: number) => void;

  // Terminal behavior setters (NEW v1.22.0)
  setTerminalShellPathOverride: (path: string) => void;
  setTerminalCopyOnSelect: (enabled: boolean) => void;
  setTerminalPasteShortcut: (shortcut: 'ctrl+v' | 'ctrl+shift+v') => void;

  // VCS setters (NEW v1.22.0)
  setVcsCommitMessageTemplate: (template: string) => void;
  setVcsDefaultAutoStage: (mode: AutoStageMode) => void;
  setVcsDefaultMergeStrategy: (strategy: MergeStrategy) => void;
  setNewTerminalIsolation: (mode: NewTerminalIsolation) => void;
  setPrMethod: (method: PrMethodPreference) => void;
  setPrDraftByDefault: (draft: boolean) => void;
  setPrBodyTemplate: (template: string) => void;
  setTaskWorktreeRoot: (path: string) => void;
  setTaskSetupFiles: (repoPath: string, files: string[] | null) => void;
  openNewTaskModal: (repoPath?: string | null) => void;
  closeNewTaskModal: () => void;
  openNewRaceModal: (repoPath?: string | null, prompt?: string | null) => void;
  closeNewRaceModal: () => void;
  openOrchestrateModal: () => void;
  closeOrchestrateModal: () => void;
  /** Open (or focus) the Orchestrations tab, optionally on one orchestration. */
  openOrchestrationsTab: (selectId?: string) => void;
  selectOrchestration: (id: string | null) => void;
  setRaceCheckCommand: (repoPath: string, command: string) => void;
  setRaceCheckTimeoutMin: (minutes: number) => void;
  /** Open (or focus) the Race compare tab. */
  openRaceTab: (raceId: string, title: string) => void;
  openDecideRace: (raceId: string, mode: 'decide' | 'abandon') => void;
  closeDecideRace: () => void;
  openFinishTask: (terminalId: string, closeAfter: boolean) => void;
  closeFinishTask: () => void;
  setSessionFilter: (filter: SessionFilter) => void;
  setVcsChangelistsConfirmDelete: (enabled: boolean) => void;
  setConfirmCloseSession: (enabled: boolean) => void;

  // Claude setters (NEW v1.22.0)
  setClaudeDefaultModel: (model: string | null) => void;
  setClaudeBinaryPathOverride: (path: string) => void;

  setPinnedRepoPath: (path: string | null) => void;
  openFileTab: (path: string) => Promise<void>;
  requestEditorNavigation: (path: string, line: number, column: number) => void;
  clearEditorNavigation: (requestId: number) => void;
  openDiffTab: (path: string, repoRoot: string, relativePath: string) => Promise<void>;
  closeFileTab: (path: string) => void;
  setActiveFilePath: (path: string | null) => void;
  setFileTabContent: (path: string, content: string) => void;
  setFileTabError: (path: string, error: string | null) => void;
  setFileTabMode: (path: string, mode: 'edit' | 'diff' | 'preview') => void;
  saveFileTab: (path: string) => Promise<void>;
  reloadFileTab: (path: string) => Promise<void>;
  setExplorerHeightRatio: (ratio: number) => void;
  setRepositoriesHeightRatio: (ratio: number) => void;
  toggleToolsCollapsed: () => void;
  setSidebarNav: (nav: SidebarNav) => void;
  toggleSessionsCollapsed: () => void;
  toggleExplorerCollapsed: () => void;
  setSessionsHeightRatio: (ratio: number) => void;

  // Global Search actions (Ctrl+Shift+F)
  openGlobalSearch: () => void;
  closeGlobalSearch: () => void;
  toggleGlobalSearch: () => void;

  // Grid actions
  toggleGridMode: () => void;
  setGridMode: (enabled: boolean) => void;
  addToGrid: (terminalId: string) => void;
  removeFromGrid: (terminalId: string) => void;
  setGridTerminals: (terminalIds: string[]) => void;
  setGridLayout: (layout: GridLayout) => void;
  setGridFocusedIndex: (index: number | null) => void;
  clearGrid: () => void;
  swapGridPositions: (fromIndex: number, toIndex: number) => void;
  replaceInGrid: (index: number, terminalId: string) => void;

  // Command Palette actions (F1)
  openCommandPalette: () => void;
  closeCommandPalette: () => void;
  toggleCommandPalette: () => void;

  // Session History actions (F2)
  openSessionHistory: () => void;
  closeSessionHistory: () => void;

  // Crash Recovery actions (F3)
  setShowRestoreBanner: (show: boolean) => void;
  setPendingRestoreConfigs: (configs: SavedTerminalConfig[] | null) => void;

  // Split Pane actions (Ctrl+\)
  toggleSplitMode: () => void;
  setSplitMode: (enabled: boolean) => void;
  setSplitTerminals: (ids: [string, string] | null) => void;
  setSplitOrientation: (orientation: SplitOrientation) => void;
  setSplitRatio: (ratio: number) => void;
  clearSplit: () => void;

  // Workspaces actions (F4)
  toggleWorkspaces: () => void;

  // Snippets actions (F5)
  openSnippetsModal: () => void;
  closeSnippetsModal: () => void;

  // Claude Config actions (F6)
  openClaudeConfig: () => void;
  closeClaudeConfig: () => void;

  // Session Timeline actions (F7)
  openSessionTimeline: () => void;
  closeSessionTimeline: () => void;
  toggleSessionTimeline: () => void;

  // Memory Editor actions (F8)
  openMemoryEditor: () => void;
  closeMemoryEditor: () => void;

  // What's New actions
  openWhatsNew: () => void;
  closeWhatsNew: () => void;
  setLastSeenVersion: (version: string) => void;

  // Paste-as-File actions
  openPasteDrawer: (seed?: { content?: string; targetTerminalId?: string | null }) => void;
  closePasteDrawer: () => void;
  setPasteAutoDetectEnabled: (enabled: boolean) => void;
  setPasteAutoDetectThresholdBytes: (n: number) => void;
  setPasteAutoDetectThresholdLines: (n: number) => void;
  setPastePromptTemplate: (s: string) => void;
  setPasteRetention: (r: 'close' | 'days' | 'forever') => void;
  setPasteRetentionDays: (n: number) => void;

  // Prompt Editor actions
  openPromptEditor: (terminalId?: string | null, seedText?: string | null) => void;
  closePromptEditor: () => void;
  setPromptDraft: (terminalId: string, text: string) => void;
  clearPromptDraft: (terminalId: string) => void;
  setPromptEditorShortcutEnabled: (enabled: boolean) => void;
}

export interface SavedTerminalConfig {
  id: string;
  label: string;
  nickname: string | null;
  working_directory: string;
  claude_args: string[];
  env_vars: Record<string, string>;
  color_tag: string | null;
  claude_session_id?: string | null;
  agent: AgentKind;
  credential_bindings?: CredentialBinding[];
  /** Raw task JSON from the saved row; run through `normalizeTask`. */
  task?: unknown;
  /** Legacy pre-view-mode boolean; read only through `viewModeOf`. */
  insight_layer?: boolean;
  view_mode?: ViewMode;
}

// Helper to determine optimal layout based on terminal count
export function getOptimalLayout(count: number): GridLayout {
  switch (count) {
    case 1: return '1x1';
    case 2: return '1x2';
    case 3: return '1x3';
    case 4: return '2x2';
    case 5:
    case 6: return '2x3';
    case 7:
    case 8: return '2x4';
    default: return '1x1';
  }
}

// How many cells each layout holds. Used by `addToGrid` to decide whether the
// user's manual layout choice can accommodate a new terminal without being
// silently changed by `getOptimalLayout`.
export const GRID_CAPACITIES: Record<GridLayout, number> = {
  '1x1': 1,
  '1x2': 2, '2x1': 2,
  '1x3': 3, '3x1': 3,
  '2x2': 4,
  '2x3': 6, '3x2': 6,
  '2x4': 8, '4x2': 8,
};

export const useAppStore = create<AppState>()(
  persist(
    (set) => ({
      sidebarOpen: true,
      sidebarCollapsed: false,
      sidebarWidth: 260,
      hintsOpen: false,
      changesOpen: false,
      settingsOpen: false,
      profileModalOpen: false,
      editingProfileId: null,
      newTerminalModalOpen: false,
      newTerminalPreselectedAgent: null,
      workspaceModalOpen: false,
      worktreeModalOpen: false,
      worktreeModalRepoPath: null,
      pushModalOpen: false,
      pushModalRepoPath: null,
      defaultClaudeArgs: [],
      defaultAgentArgs: { claude: [], codex: [], cursor: [], antigravity: [] },
      notifyOnFinish: true,
      unreadNotificationCount: 0,
      incrementUnreadNotifications: () =>
        set((s) => ({ unreadNotificationCount: s.unreadNotificationCount + 1 })),
      clearUnreadNotifications: () => set({ unreadNotificationCount: 0 }),
      globalBusy: null,
      setGlobalBusy: (label) => set({ globalBusy: label }),
      restoreSession: true,
      recordSessionLogs: true,
      telemetryEnabled: true,
      errorReportingEnabled: true,
      lspEnabled: true,
      learnEnabled: true,
      learnLevel: 1,
      learnOpen: false,
      costTrackingEnabled: false,
      defaultViewMode: 'cli',
      sessionBudgetUsd: 0,
      showGitPanel: true,
      showFileTree: true,

      // Terminal appearance defaults (issue #21).
      // Scrollback default reduced from 100k → 50k to ease grid-mode memory.
      terminalFontFamily: DEFAULT_TERMINAL_FONT_FAMILY,
      terminalFontSize: DEFAULT_TERMINAL_FONT_SIZE,
      terminalLineHeight: 1.2,
      terminalCursorStyle: 'bar' as TerminalCursorStyle,
      terminalCursorBlink: true,
      terminalScrollback: 50000,
      terminalTheme: 'auto' as TerminalThemeName, // follow the app's light/dark appearance
      terminalScrollbarMode: 'auto-hide' as TerminalScrollbarMode,
      terminalLegacyUnicodeWidths: false,

      // Appearance & Behavior defaults (NEW v1.22.0)
      themeMode: 'dark' as ThemeMode, // Midnight dark is the signature default
      uiDensity: 'comfortable' as UiDensity,
      tabHeight: 'medium' as TabHeight,
      colorfulFolderIcons: false,
      accentColorHex: DEFAULT_ACCENT_COLOR,
      uiFontScale: DEFAULT_UI_FONT_SCALE,
      uiReduceMotion: false,
      uiReduceMotionUserSet: false,
      showStatusBar: true,
      showTabActivity: true,
      contextMeterEnabled: true,
      claudeContextWindow: 'auto',
      usageLimitsEnabled: true,
      claudeQuotaEnabled: false,
      compactTitleBar: false,
      notificationSoundEnabled: false,
      notificationSoundRepeat: false,
      dndEnabled: false,
      dndStart: '22:00',
      dndEnd: '08:00',
      sessionAutoSaveIntervalSec: 30,
      confirmOnAppClose: true,

      // Editor defaults (NEW v1.22.0)
      editorTabSize: 2,
      editorRenderWhitespace: false,
      editorWordWrap: true,
      editorMinimap: false,
      editorAutoSaveOnBlur: false,
      editorFontFamily: DEFAULT_EDITOR_FONT_FAMILY,
      editorFontSize: 13,
      editorLineHeight: 1.5,

      // Terminal behavior defaults (NEW v1.22.0)
      terminalShellPathOverride: '',
      terminalCopyOnSelect: false,
      terminalPasteShortcut: 'ctrl+v' as 'ctrl+v' | 'ctrl+shift+v',

      // VCS defaults (NEW v1.22.0)
      vcsCommitMessageTemplate: '',
      vcsDefaultAutoStage: 'none' as AutoStageMode,
      vcsDefaultMergeStrategy: 'merge' as MergeStrategy,
      newTerminalIsolation: 'ask' as NewTerminalIsolation,
      taskWorktreeRoot: '',
      taskSetupFiles: {},
      prMethod: 'auto' as PrMethodPreference,
      prDraftByDefault: false,
      autoCleanupMergedPrs: false,
      prBodyTemplate: DEFAULT_PR_BODY_TEMPLATE,
      createPrModalOpen: false,
      createPrRepoPath: null,
      createPrTerminalId: null,
      ciRepairTerminalId: null,
      createPrExtraBody: null,
      raceCheckCommands: {},
      raceCheckTimeoutMin: 10,
      newRaceModalOpen: false,
      newRaceRepoPath: null,
      newRacePrompt: null,
      orchestrateModalOpen: false,
      selectedOrchestrationId: null,
      decideRaceId: null,
      decideRaceMode: 'decide' as const,
      newTaskModalOpen: false,
      newTaskRepoPath: null,
      finishTaskTerminalId: null,
      finishTaskCloseAfter: false,
      sessionFilter: 'all' as SessionFilter,
      vcsChangelistsConfirmDelete: true,
      confirmCloseSession: true,

      // Claude defaults (NEW v1.22.0)
      claudeDefaultModel: null as string | null,
      claudeBinaryPathOverride: '',

      // Changes panel
      changesRefreshTrigger: 0,

      // Shared repo selection
      pinnedRepoPath: null,

      // File tabs
      openFiles: [],
      activeFilePath: null,
      editorNavigationTarget: null,
      editorNavigationSequence: 0,

      // Sidebar explorer ratio (default: explorer takes 45% of sidebar height)
      explorerHeightRatio: 0.45,
      // Tools footer collapsed by default - surfaces more explorer space; user
      // can expand on demand to reach Workspaces / Snippets / Profiles / etc.
      toolsCollapsed: true,
      // Sessions section starts collapsed so the Explorer (the more frequent
      // tool) keeps its current screen real estate by default. Users opt-in.
      sessionsCollapsed: true,
      explorerCollapsed: false,
      sidebarNav: 'sessions',
      sessionsHeightRatio: 0.35,

      // File Changes split (default: repositories takes 35% of available column)
      repositoriesHeightRatio: 0.35,

      // Global Search (Ctrl+Shift+F)
      globalSearchOpen: false,

      // Grid state
      gridMode: false,
      gridTerminalIds: [],
      gridLayout: '1x1',
      gridFocusedIndex: null,

      // Pinned tabs - id list only; terminals themselves remain ephemeral in
      // terminalStore. See src/lib/pinnedTabs.ts for the pure helpers.
      pinnedTabIds: [],
      pinnedProfileIds: [],

      // Command Palette (F1)
      commandPaletteOpen: false,
      paletteUsage: {},

      // Session History (F2)
      sessionHistoryOpen: false,

      // Crash Recovery (F3)
      showRestoreBanner: false,
      pendingRestoreConfigs: null,

      // Split Pane (Ctrl+\)
      splitMode: false,
      splitTerminalIds: null,
      splitOrientation: 'horizontal' as SplitOrientation,
      splitRatio: 0.5,

      // Workspaces (F4)
      workspacesOpen: false,

      // Snippets (F5)
      snippetsModalOpen: false,

      // Claude Config (F6)
      claudeConfigOpen: false,

      // Session Timeline (F7)
      sessionTimelineOpen: false,

      // Memory Editor (F8)
      memoryEditorOpen: false,

      // What's New
      whatsNewOpen: false,
      lastSeenVersion: null,

      // Paste-as-File drawer
      pasteDrawerOpen: false,
      pasteDrawerSeed: null,
      pasteAutoDetectEnabled: true,
      pasteAutoDetectThresholdBytes: 4096,
      pasteAutoDetectThresholdLines: 50,
      pastePromptTemplate: 'Please look at @{path}',
      pasteRetention: 'close' as 'close' | 'days' | 'forever',
      pasteRetentionDays: 7,

      // Prompt Editor
      promptEditorOpen: false,
      promptEditorTargetId: null,
      promptEditorSeed: null,
      promptDrafts: {},
      promptEditorShortcutEnabled: true,

      toggleSidebar: () => set((state) => ({ sidebarOpen: !state.sidebarOpen })),
      toggleSidebarCollapse: () => set((state) => ({ sidebarCollapsed: !state.sidebarCollapsed })),
      setSidebarCollapsed: (collapsed) => set({ sidebarCollapsed: collapsed }),
      setSidebarWidth: (width) => set({ sidebarWidth: Math.min(480, Math.max(200, width)) }),
      // The three right-side panels now share one Inspector frame, so opening
      // one closes the others (mutually exclusive → the Inspector shows exactly
      // one tab). ToolStripe/shortcuts/palette call these unchanged.
      toggleHints: () => set((state) => ({ hintsOpen: !state.hintsOpen, changesOpen: false, workspacesOpen: false, learnOpen: false })),
      toggleLearn: () => set((state) => ({ learnOpen: !state.learnOpen, changesOpen: false, workspacesOpen: false, hintsOpen: false })),
      openLearn: () => set({ learnOpen: true, changesOpen: false, workspacesOpen: false, hintsOpen: false }),
      setLearnEnabled: (v) => set(v ? { learnEnabled: true } : { learnEnabled: false, learnOpen: false }),
      setLearnLevel: (l) => set({ learnLevel: l }),
      toggleChanges: () => set((state) => ({ changesOpen: !state.changesOpen, hintsOpen: false, workspacesOpen: false, learnOpen: false })),
      triggerChangesRefresh: () => set((state) => ({ changesRefreshTrigger: state.changesRefreshTrigger + 1 })),
      openSettings: () => set({ settingsOpen: true }),
      closeSettings: () => set({ settingsOpen: false }),
      openProfileModal: (profileId) => set({ profileModalOpen: true, editingProfileId: profileId || null }),
      closeProfileModal: () => set({ profileModalOpen: false, editingProfileId: null }),
      openNewTerminalModal: (agent) => set({ newTerminalModalOpen: true, newTerminalPreselectedAgent: agent ?? null }),
      closeNewTerminalModal: () => set({ newTerminalModalOpen: false, newTerminalPreselectedAgent: null }),
      openWorkspaceModal: () => set({ workspaceModalOpen: true }),
      closeWorkspaceModal: () => set({ workspaceModalOpen: false }),
      openWorktreeModal: (repoPath) => set({ worktreeModalOpen: true, worktreeModalRepoPath: repoPath }),
      closeWorktreeModal: () => set({ worktreeModalOpen: false, worktreeModalRepoPath: null }),
      openPushModal: (repoPath) => set({ pushModalOpen: true, pushModalRepoPath: repoPath }),
      closePushModal: () => set({ pushModalOpen: false, pushModalRepoPath: null }),
      openCreatePrModal: (repoPath, terminalId, extraBody) => set({ createPrModalOpen: true, createPrRepoPath: repoPath, createPrTerminalId: terminalId, createPrExtraBody: extraBody ?? null }),
      closeCreatePrModal: () => set({ createPrModalOpen: false, createPrRepoPath: null, createPrTerminalId: null, createPrExtraBody: null }),
      openCiRepair: (terminalId) => set({ ciRepairTerminalId: terminalId }),
      closeCiRepair: () => set({ ciRepairTerminalId: null }),
      setDefaultClaudeArgs: (args) =>
        // Mirror into defaultAgentArgs.claude so both the legacy and the
        // per-agent readers stay in sync from any writer.
        set((s) => ({
          defaultClaudeArgs: args,
          defaultAgentArgs: { ...s.defaultAgentArgs, claude: args },
        })),
      setDefaultAgentArgs: (agent, args) =>
        set((s) => ({
          defaultAgentArgs: { ...s.defaultAgentArgs, [agent]: args },
          // Keep the legacy field aligned when the caller updates claude.
          defaultClaudeArgs: agent === 'claude' ? args : s.defaultClaudeArgs,
        })),
      setNotifyOnFinish: (enabled) => set({ notifyOnFinish: enabled }),
      setRestoreSession: (enabled) => set({ restoreSession: enabled }),
      setTelemetryEnabled: (enabled) => set({ telemetryEnabled: enabled }),
      setRecordSessionLogs: (enabled) => set({ recordSessionLogs: enabled }),
      setErrorReportingEnabled: (enabled) => set({ errorReportingEnabled: enabled }),
      setLspEnabled: (v) => set({ lspEnabled: v }),
      setCostTrackingEnabled: (v) => set({ costTrackingEnabled: v }),
      setDefaultViewMode: (m) => set({ defaultViewMode: m }),
      setSessionBudgetUsd: (v) => set({ sessionBudgetUsd: Math.max(0, v) }),
      setShowGitPanel: (enabled) => set({ showGitPanel: enabled }),
      setShowFileTree: (enabled) => set({ showFileTree: enabled }),

      // Terminal appearance setters (issue #21). Numeric setters clamp at the
      // store boundary so out-of-range values from any caller (UI or restored
      // persisted state) can't poison xterm options.
      setTerminalFontFamily: (font) => set({ terminalFontFamily: font || DEFAULT_TERMINAL_FONT_FAMILY }),
      setTerminalFontSize: (size) => set({ terminalFontSize: Math.max(8, Math.min(32, Math.round(size))) }),
      setTerminalLineHeight: (height) => set({ terminalLineHeight: Math.max(1.0, Math.min(2.0, Math.round(height * 10) / 10)) }),
      setTerminalCursorStyle: (style) => set({ terminalCursorStyle: style }),
      setTerminalCursorBlink: (enabled) => set({ terminalCursorBlink: enabled }),
      setTerminalScrollback: (lines) => set({ terminalScrollback: Math.max(100, Math.min(1000000, Math.round(lines))) }),
      setTerminalTheme: (theme) => set({ terminalTheme: theme }),
      setTerminalScrollbarMode: (mode) => set({ terminalScrollbarMode: mode }),
      setTerminalLegacyUnicodeWidths: (enabled) => set({ terminalLegacyUnicodeWidths: enabled }),

      // Appearance & Behavior setters (NEW v1.22.0).
      // Numeric setters clamp; string setters validate shape and fall back.
      setThemeMode: (mode) => set({ themeMode: mode }),
      setUiDensity: (density) => set({ uiDensity: density }),
      setTabHeight: (h) => set({ tabHeight: h }),
      setColorfulFolderIcons: (v) => set({ colorfulFolderIcons: v }),
      setAccentColorHex: (hex) => {
        const ok = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(hex);
        set({ accentColorHex: ok ? hex : DEFAULT_ACCENT_COLOR });
      },
      setUiFontScale: (scale) =>
        set({ uiFontScale: Math.max(0.85, Math.min(1.25, Math.round(scale * 100) / 100)) }),
      setUiReduceMotion: (enabled) => set({ uiReduceMotion: enabled, uiReduceMotionUserSet: true }),
      setShowStatusBar: (v) => set({ showStatusBar: v }),
      setShowTabActivity: (v) => set({ showTabActivity: v }),
      setContextMeterEnabled: (v) => set({ contextMeterEnabled: v }),
      setUsageLimitsEnabled: (v) => set({ usageLimitsEnabled: v }),
      setClaudeQuotaEnabled: (v) => set({ claudeQuotaEnabled: v }),
      setClaudeContextWindow: (v) => set({ claudeContextWindow: v }),
      setCompactTitleBar: (v) => set({ compactTitleBar: v }),
      setNotificationSoundEnabled: (enabled) => set({ notificationSoundEnabled: enabled }),
      setNotificationSoundRepeat: (enabled) => set({ notificationSoundRepeat: enabled }),
      setDndEnabled: (enabled) => set({ dndEnabled: enabled }),
      setDndStart: (hhmm) => set({ dndStart: /^\d{2}:\d{2}$/.test(hhmm) ? hhmm : '22:00' }),
      setDndEnd: (hhmm) => set({ dndEnd: /^\d{2}:\d{2}$/.test(hhmm) ? hhmm : '08:00' }),
      setSessionAutoSaveIntervalSec: (sec) =>
        set({ sessionAutoSaveIntervalSec: Math.max(10, Math.min(600, Math.round(sec))) }),
      setConfirmOnAppClose: (enabled) => set({ confirmOnAppClose: enabled }),

      // Editor setters (NEW v1.22.0)
      setEditorTabSize: (size) =>
        set({ editorTabSize: Math.max(1, Math.min(8, Math.round(size))) }),
      setEditorRenderWhitespace: (enabled) => set({ editorRenderWhitespace: enabled }),
      setEditorWordWrap: (enabled) => set({ editorWordWrap: enabled }),
      setEditorMinimap: (enabled) => set({ editorMinimap: enabled }),
      setEditorAutoSaveOnBlur: (enabled) => set({ editorAutoSaveOnBlur: enabled }),
      setEditorFontFamily: (family) =>
        set({ editorFontFamily: family || DEFAULT_EDITOR_FONT_FAMILY }),
      setEditorFontSize: (size) =>
        set({ editorFontSize: Math.max(8, Math.min(32, Math.round(size))) }),
      setEditorLineHeight: (height) =>
        set({ editorLineHeight: Math.max(1.0, Math.min(2.0, Math.round(height * 10) / 10)) }),

      // Terminal behavior setters (NEW v1.22.0)
      setTerminalShellPathOverride: (path) => set({ terminalShellPathOverride: path }),
      setTerminalCopyOnSelect: (enabled) => set({ terminalCopyOnSelect: enabled }),
      setTerminalPasteShortcut: (s) => set({ terminalPasteShortcut: s }),

      // VCS setters (NEW v1.22.0)
      setVcsCommitMessageTemplate: (template) => set({ vcsCommitMessageTemplate: template }),
      setVcsDefaultAutoStage: (mode) => set({ vcsDefaultAutoStage: mode }),
      setVcsDefaultMergeStrategy: (strategy) => set({ vcsDefaultMergeStrategy: strategy }),
      setNewTerminalIsolation: (mode) => set({ newTerminalIsolation: mode }),
      setPrMethod: (method) => set({ prMethod: method }),
      setPrDraftByDefault: (draft) => set({ prDraftByDefault: draft }),
      setAutoCleanupMergedPrs: (on) => set({ autoCleanupMergedPrs: on }),
      setPrBodyTemplate: (template) => set({ prBodyTemplate: template }),
      setTaskWorktreeRoot: (path) => set({ taskWorktreeRoot: path }),
      setTaskSetupFiles: (repoPath, files) => set((state) => {
        const next = { ...state.taskSetupFiles };
        if (files === null) delete next[repoPath];
        else next[repoPath] = files;
        return { taskSetupFiles: next };
      }),
      openNewTaskModal: (repoPath) => set({ newTaskModalOpen: true, newTaskRepoPath: repoPath ?? null }),
      closeNewTaskModal: () => set({ newTaskModalOpen: false, newTaskRepoPath: null }),
      openNewRaceModal: (repoPath, prompt) => set({ newRaceModalOpen: true, newRaceRepoPath: repoPath ?? null, newRacePrompt: prompt ?? null }),
      closeNewRaceModal: () => set({ newRaceModalOpen: false, newRaceRepoPath: null, newRacePrompt: null }),
      openOrchestrateModal: () => set({ orchestrateModalOpen: true }),
      closeOrchestrateModal: () => set({ orchestrateModalOpen: false }),
      openOrchestrationsTab: (selectId) => set((state) => {
        const path = ORCHESTRATIONS_TAB;
        const selected = selectId ?? state.selectedOrchestrationId;
        if (state.openFiles.some((t) => t.path === path)) return { activeFilePath: path, selectedOrchestrationId: selected };
        return {
          openFiles: [...state.openFiles, {
            path, content: 'Orchestrations', original: 'Orchestrations', loading: false, saving: false, error: null,
            mode: 'orchestrations' as const, headContent: '', repoRoot: null, relativePath: null,
          }],
          activeFilePath: path,
          selectedOrchestrationId: selected,
          gridMode: false,
        };
      }),
      selectOrchestration: (id) => set({ selectedOrchestrationId: id }),
      setRaceCheckCommand: (repoPath, command) => set((state) => {
        const next = { ...state.raceCheckCommands };
        if (command.trim()) next[repoPath] = command.trim();
        else delete next[repoPath];
        return { raceCheckCommands: next };
      }),
      setRaceCheckTimeoutMin: (minutes) => set({ raceCheckTimeoutMin: Math.min(180, Math.max(1, Math.round(minutes) || 10)) }),
      openRaceTab: (raceId, title) => set((state) => {
        const path = `race:${raceId}`;
        if (state.openFiles.some((t) => t.path === path)) return { activeFilePath: path };
        return {
          openFiles: [...state.openFiles, {
            path, content: title, original: title, loading: false, saving: false, error: null,
            mode: 'race' as const, headContent: '', repoRoot: null, relativePath: null,
          }],
          activeFilePath: path,
          gridMode: false,
        };
      }),
      openDecideRace: (raceId, mode) => set({ decideRaceId: raceId, decideRaceMode: mode }),
      closeDecideRace: () => set({ decideRaceId: null }),
      openFinishTask: (terminalId, closeAfter) => set({ finishTaskTerminalId: terminalId, finishTaskCloseAfter: closeAfter }),
      closeFinishTask: () => set({ finishTaskTerminalId: null, finishTaskCloseAfter: false }),
      setSessionFilter: (filter) => set({ sessionFilter: filter }),
      setVcsChangelistsConfirmDelete: (enabled) => set({ vcsChangelistsConfirmDelete: enabled }),
      setConfirmCloseSession: (enabled) => set({ confirmCloseSession: enabled }),

      // Claude setters (NEW v1.22.0)
      setClaudeDefaultModel: (model) => set({ claudeDefaultModel: model }),
      setClaudeBinaryPathOverride: (path) => set({ claudeBinaryPathOverride: path }),

      setPinnedRepoPath: (path) => set({ pinnedRepoPath: path }),
      setExplorerHeightRatio: (ratio) => set({
        explorerHeightRatio: Math.max(0.15, Math.min(0.85, ratio)),
      }),
      setRepositoriesHeightRatio: (ratio) => set({
        repositoriesHeightRatio: Math.max(0.15, Math.min(0.85, ratio)),
      }),
      toggleToolsCollapsed: () => set((state) => ({ toolsCollapsed: !state.toolsCollapsed })),
      setSidebarNav: (nav) => set({ sidebarNav: nav }),
      toggleSessionsCollapsed: () => set((state) => ({ sessionsCollapsed: !state.sessionsCollapsed })),
      toggleExplorerCollapsed: () => set((state) => ({ explorerCollapsed: !state.explorerCollapsed })),
      setSessionsHeightRatio: (ratio) =>
        set({ sessionsHeightRatio: Math.max(0.15, Math.min(0.85, ratio)) }),

      openGlobalSearch: () => set({ globalSearchOpen: true }),
      closeGlobalSearch: () => set({ globalSearchOpen: false }),
      toggleGlobalSearch: () => set((state) => ({ globalSearchOpen: !state.globalSearchOpen })),

      setActiveFilePath: (path) => set({ activeFilePath: path }),

      requestEditorNavigation: (path, line, column) => set((state) => {
        const requestId = state.editorNavigationSequence + 1;
        return {
          editorNavigationSequence: requestId,
          editorNavigationTarget: {
            path,
            line: Math.max(1, Math.floor(line)),
            column: Math.max(1, Math.floor(column)),
            requestId,
          },
        };
      }),

      clearEditorNavigation: (requestId) => set((state) => (
        state.editorNavigationTarget?.requestId === requestId
          ? { editorNavigationTarget: null }
          : {}
      )),

      setFileTabContent: (path, content) => set((state) => ({
        openFiles: state.openFiles.map((t) =>
          t.path === path ? { ...t, content } : t
        ),
      })),

      setFileTabError: (path, error) => set((state) => ({
        openFiles: state.openFiles.map((t) =>
          t.path === path ? { ...t, error, loading: false } : t
        ),
      })),

      openFileTab: async (path) => {
        const existing = (useAppStore.getState().openFiles).find((t) => t.path === path);
        if (existing) {
          set({ activeFilePath: path });
          return;
        }
        set((state) => ({
          openFiles: [
            ...state.openFiles,
            { path, content: '', original: '', loading: true, saving: false, error: null, mode: 'edit', headContent: '', repoRoot: null, relativePath: null },
          ],
          activeFilePath: path,
        }));
        try {
          const text = await invoke<string>('read_text_file', { path });
          set((state) => ({
            openFiles: state.openFiles.map((t) =>
              t.path === path ? { ...t, content: text, original: text, loading: false, error: null } : t
            ),
          }));
        } catch (err) {
          const message = typeof err === 'string' ? err : 'Failed to read file';
          set((state) => ({
            openFiles: state.openFiles.map((t) =>
              t.path === path ? { ...t, loading: false, error: message } : t
            ),
          }));
        }
      },

      openDiffTab: async (path, repoRoot, relativePath) => {
        // If already open, just switch into diff mode (fetch HEAD if not loaded).
        const existing = useAppStore.getState().openFiles.find((t) => t.path === path);
        if (existing) {
          set({ activeFilePath: path });
          // Ensure repo context + mode are set so the toggle works.
          set((state) => ({
            openFiles: state.openFiles.map((t) =>
              t.path === path
                ? { ...t, mode: 'diff', repoRoot, relativePath }
                : t
            ),
          }));
          // If HEAD content hasn't been fetched yet, grab it.
          if (!existing.repoRoot) {
            try {
              const head = await invoke<string>('get_git_head_content', { path: repoRoot, file: relativePath });
              set((state) => ({
                openFiles: state.openFiles.map((t) =>
                  t.path === path ? { ...t, headContent: head } : t
                ),
              }));
            } catch {
              // Non-fatal - leave headContent empty; diff will render against "".
            }
          }
          return;
        }
        // Fresh open: fetch both sides in parallel so the diff appears in one render.
        set((state) => ({
          openFiles: [
            ...state.openFiles,
            { path, content: '', original: '', loading: true, saving: false, error: null, mode: 'diff', headContent: '', repoRoot, relativePath },
          ],
          activeFilePath: path,
        }));
        try {
          const [text, head] = await Promise.all([
            invoke<string>('read_text_file', { path }),
            invoke<string>('get_git_head_content', { path: repoRoot, file: relativePath }).catch(() => ''),
          ]);
          set((state) => ({
            openFiles: state.openFiles.map((t) =>
              t.path === path ? { ...t, content: text, original: text, headContent: head, loading: false, error: null } : t
            ),
          }));
        } catch (err) {
          const message = typeof err === 'string' ? err : 'Failed to read file';
          set((state) => ({
            openFiles: state.openFiles.map((t) =>
              t.path === path ? { ...t, loading: false, error: message } : t
            ),
          }));
        }
      },

      setFileTabMode: (path, mode) => set((state) => ({
        openFiles: state.openFiles.map((t) =>
          t.path === path ? { ...t, mode } : t
        ),
      })),

      closeFileTab: (path) => set((state) => {
        const idx = state.openFiles.findIndex((t) => t.path === path);
        if (idx === -1) return state;
        const nextFiles = state.openFiles.filter((t) => t.path !== path);
        let nextActive = state.activeFilePath;
        if (state.activeFilePath === path) {
          // Move focus to the next tab in order, or the previous if we closed the last.
          if (nextFiles.length === 0) {
            nextActive = null;
          } else {
            const fallbackIdx = Math.min(idx, nextFiles.length - 1);
            nextActive = nextFiles[fallbackIdx].path;
          }
        }
        return { openFiles: nextFiles, activeFilePath: nextActive };
      }),

      saveFileTab: async (path) => {
        const tab = useAppStore.getState().openFiles.find((t) => t.path === path);
        if (!tab || tab.saving) return;
        set((state) => ({
          openFiles: state.openFiles.map((t) =>
            t.path === path ? { ...t, saving: true } : t
          ),
        }));
        try {
          await invoke('write_text_file', { path, content: tab.content });
          set((state) => ({
            openFiles: state.openFiles.map((t) =>
              t.path === path ? { ...t, saving: false, original: tab.content, error: null } : t
            ),
            // Refresh the git changes panel so new saves show up.
            changesRefreshTrigger: state.changesRefreshTrigger + 1,
          }));
        } catch (err) {
          const message = typeof err === 'string' ? err : 'Failed to save file';
          set((state) => ({
            openFiles: state.openFiles.map((t) =>
              t.path === path ? { ...t, saving: false, error: message } : t
            ),
          }));
          throw err;
        }
      },

      reloadFileTab: async (path) => {
        set((state) => ({
          openFiles: state.openFiles.map((t) =>
            t.path === path ? { ...t, loading: true, error: null } : t
          ),
        }));
        try {
          const text = await invoke<string>('read_text_file', { path });
          set((state) => ({
            openFiles: state.openFiles.map((t) =>
              t.path === path ? { ...t, content: text, original: text, loading: false, error: null } : t
            ),
          }));
        } catch (err) {
          const message = typeof err === 'string' ? err : 'Failed to read file';
          set((state) => ({
            openFiles: state.openFiles.map((t) =>
              t.path === path ? { ...t, loading: false, error: message } : t
            ),
          }));
        }
      },

      // Grid actions
      toggleGridMode: () => set((state) => ({ gridMode: !state.gridMode })),
      setGridMode: (enabled) => set({ gridMode: enabled }),
      addToGrid: (terminalId) => set((state) => {
        if (state.gridTerminalIds.includes(terminalId)) return state;
        if (state.gridTerminalIds.length >= MAX_GRID_TERMINALS) return state;
        const newIds = [...state.gridTerminalIds, terminalId];
        // Preserve the user's manual layout choice if it can still hold the
        // new terminal (e.g., 2x2 stays 2x2 when going from 3 -> 4 tabs).
        // Only grow to a bigger optimal layout when the current layout is
        // actually full.
        const capacity = GRID_CAPACITIES[state.gridLayout] ?? 1;
        const nextLayout = newIds.length > capacity
          ? getOptimalLayout(newIds.length)
          : state.gridLayout;
        return {
          gridTerminalIds: newIds,
          gridLayout: nextLayout,
        };
      }),
      removeFromGrid: (terminalId) => set((state) => {
        const newIds = state.gridTerminalIds.filter(id => id !== terminalId);
        return {
          gridTerminalIds: newIds,
          gridLayout: getOptimalLayout(newIds.length),
          gridFocusedIndex: state.gridFocusedIndex !== null && state.gridFocusedIndex >= newIds.length
            ? null
            : state.gridFocusedIndex,
        };
      }),
      setGridTerminals: (terminalIds) => set({
        gridTerminalIds: terminalIds.slice(0, MAX_GRID_TERMINALS),
        gridLayout: getOptimalLayout(Math.min(terminalIds.length, MAX_GRID_TERMINALS)),
      }),
      setGridLayout: (layout) => set({ gridLayout: layout }),
      setGridFocusedIndex: (index) => set({ gridFocusedIndex: index }),
      clearGrid: () => set({
        gridTerminalIds: [],
        gridLayout: '1x1',
        gridFocusedIndex: null,
        gridMode: false,
      }),
      swapGridPositions: (fromIndex, toIndex) => set((state) => {
        const newIds = [...state.gridTerminalIds];
        if (fromIndex < 0 || fromIndex >= newIds.length || toIndex < 0 || toIndex >= newIds.length) return state;
        [newIds[fromIndex], newIds[toIndex]] = [newIds[toIndex], newIds[fromIndex]];
        return { gridTerminalIds: newIds };
      }),
      replaceInGrid: (index, terminalId) => set((state) => {
        const newIds = [...state.gridTerminalIds];
        if (index < 0 || index >= newIds.length) return state;
        if (newIds.includes(terminalId)) return state;
        newIds[index] = terminalId;
        return { gridTerminalIds: newIds };
      }),

      // Pinned-tab actions. Delegate to the pure helpers in src/lib/pinnedTabs.ts
      // so the toggling logic is unit-tested independently of Zustand hydration.
      pinTab: (id) => set((s) => ({ pinnedTabIds: addPin(s.pinnedTabIds, id) })),
      unpinTab: (id) => set((s) => ({ pinnedTabIds: removePin(s.pinnedTabIds, id) })),
      toggleTabPin: (id) => set((s) => ({ pinnedTabIds: togglePin(s.pinnedTabIds, id) })),
      toggleProfilePin: (id) => set((s) => ({ pinnedProfileIds: togglePin(s.pinnedProfileIds, id) })),

      // Command Palette actions (F1)
      recordPaletteUse: (key) =>
        set((s) => {
          // Cap the persisted map so orphaned keys (e.g. snippet:<id> for a
          // deleted snippet) can't accumulate forever toward the localStorage
          // quota. Keep the most-recently-used entries.
          const MAX_PALETTE_USAGE = 300;
          const next: Record<string, { count: number; lastUsedTs: number }> = {
            ...s.paletteUsage,
            [key]: { count: (s.paletteUsage[key]?.count ?? 0) + 1, lastUsedTs: Date.now() },
          };
          const keys = Object.keys(next);
          if (keys.length <= MAX_PALETTE_USAGE) return { paletteUsage: next };
          const kept = keys
            .sort((a, b) => next[b].lastUsedTs - next[a].lastUsedTs)
            .slice(0, MAX_PALETTE_USAGE);
          const trimmed: Record<string, { count: number; lastUsedTs: number }> = {};
          for (const k of kept) trimmed[k] = next[k];
          return { paletteUsage: trimmed };
        }),
      openCommandPalette: () => set({ commandPaletteOpen: true }),
      closeCommandPalette: () => set({ commandPaletteOpen: false }),
      toggleCommandPalette: () => set((state) => ({ commandPaletteOpen: !state.commandPaletteOpen })),

      // Session History actions (F2)
      openSessionHistory: () => set({ sessionHistoryOpen: true }),
      closeSessionHistory: () => set({ sessionHistoryOpen: false }),

      // Crash Recovery actions (F3)
      setShowRestoreBanner: (show) => set({ showRestoreBanner: show }),
      setPendingRestoreConfigs: (configs) => set({ pendingRestoreConfigs: configs }),

      // Split Pane actions (Ctrl+\)
      toggleSplitMode: () => set((state) => ({ splitMode: !state.splitMode })),
      setSplitMode: (enabled) => set({ splitMode: enabled }),
      setSplitTerminals: (ids) => set({ splitTerminalIds: ids }),
      setSplitOrientation: (orientation) => set({ splitOrientation: orientation }),
      setSplitRatio: (ratio) => set({ splitRatio: Math.max(0.2, Math.min(0.8, ratio)) }),
      clearSplit: () => set({ splitMode: false, splitTerminalIds: null, splitRatio: 0.5 }),

      // Workspaces actions (F4)
      toggleWorkspaces: () => set((state) => ({ workspacesOpen: !state.workspacesOpen, changesOpen: false, hintsOpen: false, learnOpen: false })),

      // Snippets actions (F5)
      openSnippetsModal: () => set({ snippetsModalOpen: true }),
      closeSnippetsModal: () => set({ snippetsModalOpen: false }),

      // Claude Config actions (F6)
      openClaudeConfig: () => set({ claudeConfigOpen: true }),
      closeClaudeConfig: () => set({ claudeConfigOpen: false }),

      // Session Timeline actions (F7)
      openSessionTimeline: () => set({ sessionTimelineOpen: true }),
      closeSessionTimeline: () => set({ sessionTimelineOpen: false }),
      toggleSessionTimeline: () => set((state) => ({ sessionTimelineOpen: !state.sessionTimelineOpen })),

      // Memory Editor actions (F8)
      openMemoryEditor: () => set({ memoryEditorOpen: true }),
      closeMemoryEditor: () => set({ memoryEditorOpen: false }),

      // What's New actions
      openWhatsNew: () => set({ whatsNewOpen: true }),
      closeWhatsNew: () => set({ whatsNewOpen: false }),
      setLastSeenVersion: (version) => set({ lastSeenVersion: version }),

      // Paste-as-File actions
      openPasteDrawer: (seed) => set({
        pasteDrawerOpen: true,
        pasteDrawerSeed: seed
          ? { content: seed.content ?? '', targetTerminalId: seed.targetTerminalId ?? null }
          : null,
      }),
      closePasteDrawer: () => set({ pasteDrawerOpen: false, pasteDrawerSeed: null }),
      setPasteAutoDetectEnabled: (enabled) => set({ pasteAutoDetectEnabled: enabled }),
      setPasteAutoDetectThresholdBytes: (n) => set({ pasteAutoDetectThresholdBytes: Math.max(256, n) }),
      setPasteAutoDetectThresholdLines: (n) => set({ pasteAutoDetectThresholdLines: Math.max(5, n) }),
      setPastePromptTemplate: (s) => set({ pastePromptTemplate: s }),
      setPasteRetention: (r) => set({ pasteRetention: r }),
      setPasteRetentionDays: (n) => set({ pasteRetentionDays: Math.max(1, n) }),

      // Prompt Editor actions
      openPromptEditor: (terminalId, seedText) => set({
        promptEditorOpen: true,
        promptEditorTargetId: terminalId ?? null,
        promptEditorSeed: seedText ?? null,
      }),
      closePromptEditor: () => set({ promptEditorOpen: false }),
      setPromptDraft: (terminalId, text) => set((state) => ({
        promptDrafts: { ...state.promptDrafts, [terminalId]: text },
      })),
      clearPromptDraft: (terminalId) => set((state) => {
        if (!(terminalId in state.promptDrafts)) return {};
        const next = { ...state.promptDrafts };
        delete next[terminalId];
        return { promptDrafts: next };
      }),
      setPromptEditorShortcutEnabled: (enabled) => set({ promptEditorShortcutEnabled: enabled }),
    }),
    {
      name: 'claude-terminal-app',
      version: 10,
      migrate: (persistedState, version) => {
        const s = (persistedState as Partial<AppState>) ?? {};
        if (version < 1) {
          // Force cost tracking OFF for users who upgraded from a build where
          // it defaulted to true. New default is false; opt-in only.
          s.costTrackingEnabled = false;
        }
        if (version < 2) {
          // v1.26.1: restore native Ctrl+V paste. The 'ctrl+shift+v' default
          // was persisted since v1.22 but dormant (ignored by the Ctrl+V
          // handler) until v1.25 started honoring it - which silently turned
          // plain Ctrl+V into a raw ^V byte instead of a paste for everyone who
          // never explicitly chose 'ctrl+v'. Reset it so paste works again.
          s.terminalPasteShortcut = 'ctrl+v';
        }
        if (version < 3) {
          // Multi-agent support: seed defaultAgentArgs from the legacy
          // defaultClaudeArgs so users who had Claude args set don't lose
          // them. Codex/Cursor/Antigravity start empty; users can configure
          // per agent from Settings or inline in the New Terminal modal.
          s.defaultAgentArgs = {
            claude: s.defaultClaudeArgs ?? [],
            codex: [],
            cursor: [],
            antigravity: [],
          };
        }
        if (version < 4) {
          // Antigravity replaced Gemini as the fourth agent slot. Move
          // any args a user had configured under `gemini` to
          // `antigravity` so their setup carries over. Read via a
          // permissive index so we can access the legacy `gemini` key
          // that is no longer part of the AgentKind union.
          const legacy = (s.defaultAgentArgs ?? {}) as Record<string, string[] | undefined>;
          s.defaultAgentArgs = {
            claude: legacy.claude ?? s.defaultClaudeArgs ?? [],
            codex: legacy.codex ?? [],
            cursor: legacy.cursor ?? [],
            antigravity: legacy.antigravity ?? legacy.gemini ?? [],
          };
        }
        if (version < 5) {
          // Apple design language: the default accent moved from IntelliJ
          // blue (#3574F0) to Apple system blue. Users who never changed the
          // accent follow the new default; explicit choices are kept.
          if (s.accentColorHex?.toUpperCase() === '#3574F0') {
            s.accentColorHex = DEFAULT_ACCENT_COLOR;
          }
        }
        // Versions 6-7 previously flipped themeMode unconditionally (light,
        // then back to dark) during a mid-branch design shift, and v6 also
        // rewrote the accent to the current DEFAULT_ACCENT_COLOR if it was
        // '#0A84FF' - a value that was never a shipped default, which meant
        // users who had manually picked it lost their choice. Because the
        // shipped themeMode default is 'dark' both before and after this
        // branch, no persisted state actually needs rewriting. Guarding on
        // "was this the previous default?" (as v5 does for accent) here would
        // still be net-destructive, so v6/v7 are intentionally omitted from
        // the chain. Existing v6/v7 preview payloads still advance to v8 via
        // the persist middleware's automatic version bump.
        if (version < 8) {
          // Terminal theme default changed from 'dark' to 'auto' (follow the
          // app appearance). Migrate the prior default only, mirroring v5's
          // accent pattern; explicit 'light' or a named theme stays put.
          if (s.terminalTheme === 'dark') {
            s.terminalTheme = 'auto';
          }
        }
        if (version < 9) {
          // The Attention inbox navigator was removed. A sidebar persisted on
          // it would render an empty body, so fall back to Sessions.
          if ((s.sidebarNav as string | undefined) === 'attention') {
            s.sidebarNav = 'sessions';
          }
        }
        if (version < 10) {
          // The insight layer boolean became a three-way view mode. A user
          // who started sessions with the layer on gets Mixed (the same
          // layout); everyone else gets CLI.
          const legacy = s as Record<string, unknown>;
          s.defaultViewMode = legacy.insightLayerDefault === true ? 'mixed' : 'cli';
          delete legacy.insightLayerDefault;
        }
        return s as AppState;
      },
      partialize: (state) => ({
        sidebarOpen: state.sidebarOpen,
        sidebarCollapsed: state.sidebarCollapsed,
        sidebarWidth: state.sidebarWidth,
        hintsOpen: state.hintsOpen,
        changesOpen: state.changesOpen,
        defaultClaudeArgs: state.defaultClaudeArgs,
        defaultAgentArgs: state.defaultAgentArgs,
        notifyOnFinish: state.notifyOnFinish,
        restoreSession: state.restoreSession,
        recordSessionLogs: state.recordSessionLogs,
        telemetryEnabled: state.telemetryEnabled,
        errorReportingEnabled: state.errorReportingEnabled,
        lspEnabled: state.lspEnabled,
        learnEnabled: state.learnEnabled,
        learnLevel: state.learnLevel,
        learnOpen: state.learnOpen,
        costTrackingEnabled: state.costTrackingEnabled,
        defaultViewMode: state.defaultViewMode,
        sessionBudgetUsd: state.sessionBudgetUsd,
        showGitPanel: state.showGitPanel,
        showFileTree: state.showFileTree,
        terminalFontFamily: state.terminalFontFamily,
        terminalFontSize: state.terminalFontSize,
        terminalLineHeight: state.terminalLineHeight,
        terminalCursorStyle: state.terminalCursorStyle,
        terminalCursorBlink: state.terminalCursorBlink,
        terminalScrollback: state.terminalScrollback,
        terminalTheme: state.terminalTheme,
        terminalScrollbarMode: state.terminalScrollbarMode,
        terminalLegacyUnicodeWidths: state.terminalLegacyUnicodeWidths,
        explorerHeightRatio: state.explorerHeightRatio,
        toolsCollapsed: state.toolsCollapsed,
        sessionsCollapsed: state.sessionsCollapsed,
        explorerCollapsed: state.explorerCollapsed,
        sidebarNav: state.sidebarNav,
        sessionsHeightRatio: state.sessionsHeightRatio,
        repositoriesHeightRatio: state.repositoriesHeightRatio,
        workspacesOpen: state.workspacesOpen,
        lastSeenVersion: state.lastSeenVersion,
        pasteAutoDetectEnabled: state.pasteAutoDetectEnabled,
        pasteAutoDetectThresholdBytes: state.pasteAutoDetectThresholdBytes,
        pasteAutoDetectThresholdLines: state.pasteAutoDetectThresholdLines,
        pastePromptTemplate: state.pastePromptTemplate,
        pasteRetention: state.pasteRetention,
        pasteRetentionDays: state.pasteRetentionDays,
        promptEditorShortcutEnabled: state.promptEditorShortcutEnabled,

        // Appearance & Behavior (NEW v1.22.0)
        themeMode: state.themeMode,
        uiDensity: state.uiDensity,
        tabHeight: state.tabHeight,
        colorfulFolderIcons: state.colorfulFolderIcons,
        accentColorHex: state.accentColorHex,
        uiFontScale: state.uiFontScale,
        uiReduceMotion: state.uiReduceMotion,
        uiReduceMotionUserSet: state.uiReduceMotionUserSet,
        paletteUsage: state.paletteUsage,
        showStatusBar: state.showStatusBar,
        showTabActivity: state.showTabActivity,
        contextMeterEnabled: state.contextMeterEnabled,
        claudeContextWindow: state.claudeContextWindow,
        usageLimitsEnabled: state.usageLimitsEnabled,
        claudeQuotaEnabled: state.claudeQuotaEnabled,
        compactTitleBar: state.compactTitleBar,
        notificationSoundEnabled: state.notificationSoundEnabled,
        notificationSoundRepeat: state.notificationSoundRepeat,
        dndEnabled: state.dndEnabled,
        dndStart: state.dndStart,
        dndEnd: state.dndEnd,
        sessionAutoSaveIntervalSec: state.sessionAutoSaveIntervalSec,
        confirmOnAppClose: state.confirmOnAppClose,

        // Editor (NEW v1.22.0)
        editorTabSize: state.editorTabSize,
        editorRenderWhitespace: state.editorRenderWhitespace,
        editorWordWrap: state.editorWordWrap,
        editorMinimap: state.editorMinimap,
        editorAutoSaveOnBlur: state.editorAutoSaveOnBlur,
        editorFontFamily: state.editorFontFamily,
        editorFontSize: state.editorFontSize,
        editorLineHeight: state.editorLineHeight,

        // Terminal behavior (NEW v1.22.0)
        terminalShellPathOverride: state.terminalShellPathOverride,
        terminalCopyOnSelect: state.terminalCopyOnSelect,
        terminalPasteShortcut: state.terminalPasteShortcut,

        // VCS (NEW v1.22.0)
        vcsCommitMessageTemplate: state.vcsCommitMessageTemplate,
        vcsDefaultAutoStage: state.vcsDefaultAutoStage,
        vcsDefaultMergeStrategy: state.vcsDefaultMergeStrategy,
        newTerminalIsolation: state.newTerminalIsolation,
        taskWorktreeRoot: state.taskWorktreeRoot,
        taskSetupFiles: state.taskSetupFiles,
        raceCheckCommands: state.raceCheckCommands,
        raceCheckTimeoutMin: state.raceCheckTimeoutMin,
        prMethod: state.prMethod,
        prDraftByDefault: state.prDraftByDefault,
        autoCleanupMergedPrs: state.autoCleanupMergedPrs,
        prBodyTemplate: state.prBodyTemplate,
        sessionFilter: state.sessionFilter,
        vcsChangelistsConfirmDelete: state.vcsChangelistsConfirmDelete,
        confirmCloseSession: state.confirmCloseSession,

        // Claude (NEW v1.22.0)
        claudeDefaultModel: state.claudeDefaultModel,
        claudeBinaryPathOverride: state.claudeBinaryPathOverride,

        // Pinned tabs (Phase 4a). Persist pinned-tab intent WITHIN a session
        // so refreshes / new detached windows preserve the pin state.
        // Restored terminals get fresh UUIDs (Uuid::new_v4() in Rust), so
        // pins do NOT survive app restart - see the startup GC in App.tsx
        // that drops ghost ids after session restore populates the store.
        // A stable-key persistence pass (using working_directory +
        // claude_session_id) is queued as a follow-up.
        pinnedTabIds: state.pinnedTabIds,
        pinnedProfileIds: state.pinnedProfileIds,
      }),
    }
  )
);
