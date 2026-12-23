import { Component, lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useSessionContext } from './hooks/useSessionContext';
import type { ErrorInfo, ReactNode } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { reportError, reportInvokeFailure } from './lib/errorReporter';
import { TitleBar } from './components/TitleBar';
import { SidebarWindowHeader } from './components/titlebar/WindowControls';
import { Button } from './components/ui/Button';
import { Sidebar } from './components/Sidebar';
import { SidebarResizeHandle } from './components/SidebarResizeHandle';
import { TerminalTabs } from './components/TerminalTabs';
import { Inspector } from './components/Inspector';
import { Splash } from './components/Splash';
import { SettingsWindow } from './components/settings/SettingsWindow';
import { ProfileModal } from './components/ProfileModal';
import { NewTerminalModal } from './components/NewTerminalModal';
import { AddApiKeyModal } from './components/AddApiKeyModal';
import { AddAgentModal } from './components/AddAgentModal';
import { WorkspaceModal } from './components/WorkspaceModal';
import { WorktreeModal } from './components/WorktreeModal';
import { NewTaskModal } from './components/NewTaskModal';
import { NewRaceModal } from './components/NewRaceModal';
import { OrchestrateModal } from './components/OrchestrateModal';
import { RaceDecideDialog } from './components/RaceDecideDialog';
import { subscribeRaceTracking } from './store/raceStore';
import { subscribeOrchestrator } from './lib/orchestratorRuntime';
import { FinishTaskDialog } from './components/FinishTaskDialog';
import { CloseSessionConfirm } from './components/CloseSessionConfirm';
import { PushModal } from './components/PushModal';
import { CreatePullRequestModal } from './components/CreatePullRequestModal';
import { CiRepairModal } from './components/CiRepairModal';
import { SessionHistory } from './components/SessionHistory';
import { SnippetsModal } from './components/SnippetsModal';
const PasteAsFileDrawer = lazy(() => import('./components/PasteAsFileDrawer').then((m) => ({ default: m.PasteAsFileDrawer })));
const PromptEditorDrawer = lazy(() => import('./components/PromptEditorDrawer').then((m) => ({ default: m.PromptEditorDrawer })));
import { CommandPalette } from './components/CommandPalette';
import { SetupWizard } from './components/SetupWizard';
import { AutoUpdater } from './components/AutoUpdater';
import { WhatsNewModal } from './components/WhatsNewModal';
import { LoginModal } from './components/LoginModal';
import { ClaudeConfigModal } from './components/ClaudeConfigModal';
import { PreviewPanel } from './components/PreviewPanel';
import { BrowserWorkspace } from './components/browser/BrowserWorkspace';
import { GlobalSearchModal } from './components/GlobalSearchModal';
import { SessionTimeline } from './components/SessionTimeline';
import { MemoryEditor } from './components/MemoryEditor';
import { StatusBar } from './components/StatusBar';
import { ToastContainer } from './components/ToastContainer';
import { QuitDialog } from './components/titlebar/QuitDialog';
import { History } from 'lucide-react';
import { setColorfulFolderIcons } from './utils/fileIcons';
import { getWindowMode } from './lib/windowMode';
import { DragPreview } from './components/DragPreview';
import { WebviewWindow, getAllWebviewWindows } from '@tauri-apps/api/webviewWindow';
import { installTransferReceiver, requestTransfer, restoreDetachedWindow } from './lib/tabTransfer';
import { filterLivePins } from './lib/pinnedTabs';
import { keyOf, restoreLayoutKeys, upsertEntry, removeEntry, getDetachedEntries, currentGeometry } from './lib/windowLayout';
import { planRestoreModes } from './lib/restorePlan';
import { viewModeOf } from './lib/viewMode';
import { restoreTargetFor } from './lib/tasks';
import { getCurrentWindow } from '@tauri-apps/api/window';
import type { TerminalConfig } from './store/terminalStore';
import { useAppStore } from './store/appStore';
import type { SavedTerminalConfig } from './store/appStore';
import { useAgentRegistryStore } from './store/agentRegistryStore';
import { useAuthStore } from './store/authStore';
import { useTerminalStore } from './store/terminalStore';
import { openLearnFor } from './lib/openLearnFor';
import { shouldAutoLearn } from './lib/learn';
import { useLearnStore } from './store/learnStore';
import { toast } from './store/toastStore';
import { getAuthPromptSeen, subscribeToAuthEvents, rehydrateAuth } from './lib/auth';
import { applyRehydrateOutcome } from './lib/rehydrate';
import { getSyncEnabled, subscribeToSyncEvents } from './lib/sync';
import { useSyncStore } from './store/syncStore';
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts';
import { useContextUsagePoller } from './hooks/useContextUsagePoller';
import { useUsageLimits } from './hooks/useUsageLimits';
import { usePreventWebviewReload } from './hooks/usePreventWebviewReload';
import { InputContextMenu } from './components/InputContextMenu';
import { useNotification } from './hooks/useNotification';
import { useSessionStateDetection } from './hooks/useSessionStateDetection';
import { useAttentionInbox } from './hooks/useAttentionInbox';
import { usePullRequestPoller } from './hooks/usePullRequestPoller';
import {
  applyAccentColor,
  applyThemeMode,
  applyDensity,
  applyReduceMotion,
  applyUiFontScale,
  applyTabHeight,
  applyVibrancy,
} from './lib/accentTheme';
import { listen } from '@tauri-apps/api/event';
import type { TerminalMetricsPayload } from './lib/sessionMetrics';
import { invoke } from '@tauri-apps/api/core';
import { getVersion } from '@tauri-apps/api/app';

class ErrorBoundary extends Component<{ children: ReactNode }, { hasError: boolean }> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { hasError: false };
  }
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    reportError(
      error.name,
      error.message,
      `${error.stack ?? ''}\n\nReact stack:${info.componentStack ?? ''}`,
    );
  }
  render() {
    if (this.state.hasError) {
      return (
        <div className="h-screen w-screen bg-bg-primary flex items-center justify-center">
          <div className="text-center max-w-md p-6">
            <h2 className="text-text-primary text-lg font-semibold mb-2">Something went wrong</h2>
            <p className="text-text-secondary text-sm mb-4">
              The app hit an unexpected error. Reload to recover.
            </p>
            <button
              onClick={() => window.location.reload()}
              className="bg-accent-primary hover:bg-accent-secondary text-white px-4 py-2 rounded-md text-sm"
            >
              Reload
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

interface SystemStatus {
  node_installed: boolean;
  node_version: string | null;
  npm_installed: boolean;
  npm_version: string | null;
  claude_installed: boolean;
  claude_version: string | null;
}

/**
 * Boot-time refresh: if there's a refresh token in the OS keychain, swap it
 * for a fresh access token and hydrate authStore. Returns true when the user
 * is now signed in (online, or offline from the cached account when the
 * broker is unreachable), so the caller can skip the first-launch popup.
 * Only an unexpected IPC failure lands in the catch; "broker down" is a
 * regular outcome handled by applyRehydrateOutcome.
 */
async function tryRehydrateAuth(): Promise<boolean> {
  try {
    return applyRehydrateOutcome(await rehydrateAuth());
  } catch (e) {
    console.warn('[auth] rehydrate failed:', e);
    return false;
  }
}

function App() {
  useSessionContext();
  const newTaskModalOpen = useAppStore((s) => s.newTaskModalOpen);
  const newRaceModalOpen = useAppStore((s) => s.newRaceModalOpen);
  const orchestrateModalOpen = useAppStore((s) => s.orchestrateModalOpen);
  const pasteDrawerOpen = useAppStore((s) => s.pasteDrawerOpen);
  const promptEditorOpen = useAppStore((s) => s.promptEditorOpen);
  const hasOpenFiles = useAppStore((s) => s.openFiles.length > 0);
  const decideRaceId = useAppStore((s) => s.decideRaceId);
  const finishTaskTerminalId = useAppStore((s) => s.finishTaskTerminalId);
  const ciRepairTerminalId = useAppStore((s) => s.ciRepairTerminalId);
  const closeCiRepair = useAppStore((s) => s.closeCiRepair);
  const { sidebarOpen, sidebarCollapsed, sidebarWidth, setSidebarWidth, hintsOpen, changesOpen, workspacesOpen, learnOpen, learnEnabled, settingsOpen, profileModalOpen, newTerminalModalOpen, workspaceModalOpen, worktreeModalOpen, pushModalOpen, createPrModalOpen, sessionHistoryOpen, snippetsModalOpen, commandPaletteOpen, globalSearchOpen, whatsNewOpen, claudeConfigOpen, sessionTimelineOpen, memoryEditorOpen, showStatusBar, notifyOnFinish, restoreSession, triggerChangesRefresh, showRestoreBanner, pendingRestoreConfigs, setShowRestoreBanner, setPendingRestoreConfigs, lastSeenVersion, setLastSeenVersion, openWhatsNew } = useAppStore();
  const { handleTerminalOutput, updateTerminalStatus, setLoopMode, setSessionSummary, createTerminal, createShellTerminalTab, applyTerminalMetrics, adoptTerminal, detachTerminals, closeTerminal, terminals } = useTerminalStore();

  // Window identity. A torn-off ("detached") window renders the SAME full
  // layout as main (titlebar, sidebar with Sessions/Explorer, tabs, panels) but
  // skips the main-only lifecycle (setup wizard, session restore, auto-save,
  // telemetry) so it doesn't duplicate those side-effects.
  const { mode, label: windowLabel, initialIds } = getWindowMode();
  const isDetached = mode === 'detached';

  // Detached windows skip the setup gate and render the app directly.
  const [showSetup, setShowSetup] = useState<boolean | null>(isDetached ? false : null);
  // Launch splash - main window only, once per launch.
  const [showSplash, setShowSplash] = useState(!isDetached);
  // First-launch auth prompt (main window only). Gated by `getAuthPromptSeen`
  // and the boot-time refresh flow: if we can rehydrate a session from the
  // keychain, we skip the popup entirely.
  const authMode = useAuthStore((s) => s.mode);
  const authUserId = useAuthStore((s) => s.user?.id);
  const [showLoginModal, setShowLoginModal] = useState(false);
  useEffect(() => {
    if (authUserId) {
      // Sign-in may swap the account's local custom-agent working set.
      useAgentRegistryStore.getState().refresh().catch(() => {});
    }
  }, [authUserId]);
  const { notify } = useNotification();

  // Detached-window close ("ask each time") state.
  const [closePrompt, setClosePrompt] = useState(false);
  const closeConfirmedRef = useRef(false);
  const hasAdoptedRef = useRef(false);

  useKeyboardShortcuts();
  useContextUsagePoller();
  useUsageLimits();
  usePreventWebviewReload();
  useSessionStateDetection();
  useAttentionInbox();
  // Races: load history, track contender states, raise "ready to compare".
  useEffect(subscribeRaceTracking, []);
  // Main window only: every window receives `orchestrator-call`, and two
  // answering would spawn and merge twice.
  useEffect(() => (isDetached ? undefined : subscribeOrchestrator()), [isDetached]);
  usePullRequestPoller();

  // v1.22.0 - apply theme/density/accent/motion/scale on store change.
  const themeMode = useAppStore((s) => s.themeMode);
  const uiDensity = useAppStore((s) => s.uiDensity);
  const tabHeight = useAppStore((s) => s.tabHeight);
  const colorfulFolderIcons = useAppStore((s) => s.colorfulFolderIcons);
  const accentColorHex = useAppStore((s) => s.accentColorHex);
  const uiReduceMotion = useAppStore((s) => s.uiReduceMotion);
  const uiFontScale = useAppStore((s) => s.uiFontScale);
  const addKeyOpen = useAgentRegistryStore((s) => s.addKeyOpen);
  const addAgentOpen = useAgentRegistryStore((s) => s.addAgentOpen);
  useEffect(() => {
    applyThemeMode(themeMode);
    applyDensity(uiDensity);
    applyTabHeight(tabHeight);
    applyAccentColor(accentColorHex);
    applyReduceMotion(uiReduceMotion);
    applyUiFontScale(uiFontScale);
    setColorfulFolderIcons(colorfulFolderIcons);
  }, [themeMode, uiDensity, tabHeight, accentColorHex, uiReduceMotion, uiFontScale, colorfulFolderIcons]);

  // OS behind-window vibrancy (mica/acrylic) is deliberately OFF: on
  // undecorated Windows windows the DWM backdrop re-extends a caption strip
  // above the client area (verified live). The Apple material identity comes
  // from in-app translucent layers (overlays/popovers/drawers) that blur real
  // app content instead. clearEffects() also resets any effect a previous dev
  // session left applied.
  useEffect(() => {
    applyVibrancy(false);
    getCurrentWindow().clearEffects().catch(() => {}); // best-effort cleanup, safe to ignore
    // Custom agents + credentials feed the agent picker, so load them once at
    // startup. Failure here degrades to built-ins only; the settings page
    // surfaces the error when the user opens it.
    useAgentRegistryStore.getState().refresh().catch(() => {});
    // Only the main window prompts the one-time plaintext-key migration.
    // Detached windows already skip AutoUpdater / session restore / telemetry
    // heartbeat / What's New, and the backend flips its meta flag on first
    // call - firing this from a torn-off window would burn the prompt without
    // the user ever seeing the toast in a normal launch.
    if (!isDetached) {
      invoke<number>('plaintext_key_profiles_to_prompt')
        .then((n) => {
          if (n > 0) {
            toast.warning(
              `${n} profile${n === 1 ? '' : 's'} store API keys as plain text`,
              'Move them to your OS credential store from Settings > Agents > Agents & Keys, or open the profile and use the key icon next to the variable.',
            );
          }
        })
        .catch(() => {});
    }
  }, [isDetached]);

  // Follow the OS "reduce motion" setting (WCAG 2.2 SC 2.3.3) on startup and
  // whenever it changes - but only until the user makes an explicit choice in
  // Settings, after which uiReduceMotionUserSet pins their preference. Routed
  // through setState (not setUiReduceMotion) so the auto-sync never marks the
  // value as user-set. The effect above then applies it to the DOM.
  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => {
      if (useAppStore.getState().uiReduceMotionUserSet) return;
      useAppStore.setState({ uiReduceMotion: mq.matches });
    };
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  useEffect(() => {
    if (isDetached) return; // no setup wizard in torn-off windows
    // Check if Claude Code is installed on startup
    const checkSetup = async () => {
      try {
        const status = await invoke<SystemStatus>('check_system_requirements');
        setShowSetup(!status.claude_installed);
      } catch {
        setShowSetup(true);
      }
    };
    checkSetup();
  }, [isDetached]);

  // What's New check - runs after setup is confirmed
  useEffect(() => {
    if (isDetached) return;
    if (showSetup !== false) return;

    const checkWhatsNew = async () => {
      try {
        const currentVersion = await getVersion();
        if (!lastSeenVersion) {
          // Fresh install - just record the current version, no popup
          setLastSeenVersion(currentVersion);
        } else if (lastSeenVersion !== currentVersion) {
          openWhatsNew();
        }
      } catch (err) {
        reportInvokeFailure('get_version_whats_new', err);
      }
    };

    checkWhatsNew();
  }, [showSetup, lastSeenVersion, setLastSeenVersion, openWhatsNew]);

  // Push the persisted error-reporting preference to Rust on mount.
  // The Rust flag defaults to false, so until this fires no panics are reported -
  // meaning if THIS sync silently fails, the user's opt-in never lands and their
  // startup crashes go unreported. Report the failure via the global handler so
  // at least the sync-failure itself becomes visible.
  useEffect(() => {
    const enabled = useAppStore.getState().errorReportingEnabled;
    invoke('set_error_reporting_enabled', { enabled }).catch((err) => {
      reportInvokeFailure('set_error_reporting_enabled', err);
    });
  }, []);

  // Load the LSP/Monaco bridge only when the user has an open file.
  useEffect(() => {
    if (!hasOpenFiles) return;
    let cancelled = false;
    void import('./lib/lsp/lspClient').then(({ initLsp }) => {
      if (!cancelled) initLsp();
    });
    return () => { cancelled = true; };
  }, [hasOpenFiles]);

  // Auth boot (main window only): subscribe to `auth-tokens-received` for the
  // OAuth flow completion, then try to rehydrate from the keychain refresh
  // token. If rehydrate succeeds the user is already signed in. Otherwise
  // check the "seen the prompt before?" flag - unseen shows the LoginModal,
  // seen falls back to guest mode silently.
  useEffect(() => {
    if (isDetached) return; // main window owns the auth prompt
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    (async () => {
      unlisten = await subscribeToAuthEvents();
      if (cancelled) return;

      // Push telemetry consent to Rust before the first refresh/rehydrate
      // call, which fires here - well before send_telemetry_heartbeat (that
      // one waits on the setup check). Awaited so the flag lands before
      // rehydrate_auth; best-effort otherwise, since a failure here only
      // means this one auth request omits the installation id, which
      // send_telemetry_heartbeat corrects moments later.
      await invoke('set_telemetry_enabled', { enabled: useAppStore.getState().telemetryEnabled }).catch(() => {});
      if (cancelled) return;

      const rehydrated = await tryRehydrateAuth();
      if (cancelled) return;
      if (rehydrated) return; // already signed in - no modal needed

      const seen = await getAuthPromptSeen();
      if (cancelled) return;
      if (!seen) {
        useAuthStore.getState().setUnknown();
        setShowLoginModal(true);
      } else {
        useAuthStore.getState().setGuest();
      }
    })();
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [isDetached]);

  // Sync engine boots itself on the Rust side (post-auth), but the FE store
  // needs to know its enabled state + subscribe to status events. Guests get
  // zero events; the subscription is cheap for them.
  useEffect(() => {
    if (isDetached) return;
    let unlistenSync: (() => void) | undefined;
    (async () => {
      // Fetch initial sync-enabled state. Silently ignore pre-auth failures
      // (no user_meta yet — defaults are correct).
      try {
        const enabled = await getSyncEnabled();
        useSyncStore.getState().setEnabled(enabled);
      } catch {
        /* pre-auth, defaults OK */
      }
      unlistenSync = await subscribeToSyncEvents();
    })();
    return () => {
      unlistenSync?.();
    };
  }, [isDetached]);

  // Close the login modal automatically once auth succeeds (OAuth flow
  // completes in the browser, deep-link fires auth-tokens-received, listener
  // flips the store).
  useEffect(() => {
    if (authMode === 'authed') setShowLoginModal(false);
  }, [authMode]);

  // Ghost-pin GC. Session restore is user-triggered (banner click) and
  // restored terminals get fresh UUIDs from Uuid::new_v4() in Rust, so 100%
  // of persisted pinned ids are ghosts after app restart. The mount pass
  // below catches:
  //   - the "user dismisses the restore banner" case (no terminals ever
  //     get the old ids)
  //   - the detached-window adoption case
  //   - the "session save was empty" case
  // The restore-completion pass at the end of `handleRestore` catches the
  // "user restored terminals" case, where new terminals have been added
  // with fresh ids and every persisted pin is now a ghost.
  // Ghost pins are silently ignored by the tab-order helpers, so this is
  // purely a persistence-hygiene fix - the pinnedTabIds array would
  // otherwise grow unbounded across sessions.
  useEffect(() => {
    const { pinnedTabIds, unpinTab } = useAppStore.getState();
    const live = useTerminalStore.getState().terminals;
    const survivors = new Set(filterLivePins(pinnedTabIds, live.keys()));
    for (const id of pinnedTabIds) {
      if (!survivors.has(id)) unpinTab(id);
    }
  }, []);

  // Telemetry heartbeat - fire on startup then every 5 minutes
  useEffect(() => {
    if (isDetached) return;
    if (showSetup !== false) return;

    const sendHeartbeat = () => {
      const enabled = useAppStore.getState().telemetryEnabled;
      getVersion().then((appVersion) => {
        invoke('send_telemetry_heartbeat', { enabled, appVersion }).catch(() => {});
      });
    };

    sendHeartbeat();
    const interval = setInterval(sendHeartbeat, 5 * 60 * 1000);
    return () => clearInterval(interval);
  }, [showSetup]);

  // Receive tabs torn off / transferred into THIS window, and release tabs that
  // get transferred away. Works for both main and detached (keyed on label).
  useEffect(
    () => installTransferReceiver(windowLabel, adoptTerminal, detachTerminals),
    [windowLabel, adoptTerminal, detachTerminals],
  );

  // Pre-create the transparent, always-on-top "drag-preview" overlay (hidden)
  // once, so tab drags can show the lifted tab OUTSIDE the window without
  // per-drag window-creation latency. Main window only.
  useEffect(() => {
    if (isDetached) return;
    let cancelled = false;
    (async () => {
      try {
        const existing = await getAllWebviewWindows();
        if (cancelled || existing.some((w) => w.label === 'drag-preview')) return;
        new WebviewWindow('drag-preview', {
          url: 'index.html?mode=dragpreview',
          width: 240,
          height: 64,
          decorations: false,
          transparent: true,
          alwaysOnTop: true,
          skipTaskbar: true,
          focus: false,
          resizable: false,
          shadow: false,
          visible: false,
        });
      } catch (err) {
        reportInvokeFailure('drag_preview_create', err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isDetached]);

  // Detached windows adopt the specific tabs named in their URL: fetch configs
  // from the shared backend (no spawn) and seed scrollback from the session log.
  useEffect(() => {
    if (!isDetached || initialIds.length === 0) return;
    let cancelled = false;
    (async () => {
      try {
        if (initialIds.length > 0) {
          const all = await invoke<TerminalConfig[]>('get_terminals');
          const byId = new Map(all.map((c) => [c.id, c]));
          for (const id of initialIds) {
            const cfg = byId.get(id);
            if (!cfg) continue;
            let log: string | undefined;
            try {
              log = (await invoke<string | null>('get_session_log', { terminalId: id })) ?? undefined;
            } catch {
              /* no log - adopt without scrollback */
            }
            if (cancelled) return;
            adoptTerminal(cfg, log);
          }
        }
      } catch (err) {
        reportInvokeFailure('adopt_detached_terminals', err);
      } finally {
        if (!cancelled) hasAdoptedRef.current = true;
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isDetached, initialIds, adoptTerminal]);

  // Detached close handling: intercept the OS close button to ask the user
  // ("return to main" / "close terminals"), and auto-close once the window is
  // emptied by dragging its last tab away.
  const closeUnlistenRef = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    if (!isDetached) return;
    let active = true;
    getCurrentWindow()
      .onCloseRequested((event) => {
        if (closeConfirmedRef.current || useTerminalStore.getState().terminals.size === 0) return;
        event.preventDefault();
        setClosePrompt(true);
      })
      .then((fn) => {
        if (active) closeUnlistenRef.current = fn;
        else fn(); // effect already cleaned up before the listener resolved
      });
    return () => {
      active = false;
      closeUnlistenRef.current?.();
      closeUnlistenRef.current = undefined;
    };
  }, [isDetached]);

  const ownedTabIds = () =>
    Array.from(useTerminalStore.getState().terminals.values())
      .filter((t) => !t.scriptParentId && !t.isShellTerminal)
      .map((t) => t.config.id);

  // Remove our own close interceptor first, THEN close - so this close isn't
  // intercepted again (the close()+flag dance was unreliable in WebView2).
  const forceCloseWindow = () => {
    closeConfirmedRef.current = true;
    closeUnlistenRef.current?.();
    closeUnlistenRef.current = undefined;
    setClosePrompt(false);
    // Deliberately closing this window (return/close/emptied) means it should
    // NOT be reopened next launch - drop it from the persisted layout.
    removeEntry(windowLabel);
    void getCurrentWindow().close();
  };

  // Auto-close a detached window once it has adopted its tabs and then becomes
  // empty (last tab dragged out / returned). No prompt in that case.
  const detachedTabCount = isDetached
    ? Array.from(terminals.values()).filter((t) => !t.scriptParentId && !t.isShellTerminal).length
    : 0;
  useEffect(() => {
    if (isDetached && detachedTabCount > 0) hasAdoptedRef.current = true;
    if (isDetached && hasAdoptedRef.current && detachedTabCount === 0) {
      forceCloseWindow();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isDetached, detachedTabCount]);

  // Persist this detached window's layout (which terminals + geometry) so it
  // can be reopened on next launch. Re-persists when its tab set changes and on
  // debounced move/resize.
  useEffect(() => {
    if (!isDetached) return;
    let unMoved: (() => void) | undefined;
    let unResized: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const persist = async () => {
      const sessionKeys = Array.from(useTerminalStore.getState().terminals.values())
        .filter((t) => !t.scriptParentId && !t.isShellTerminal)
        .map((t) => keyOf(t.config));
      if (sessionKeys.length === 0) return; // empty window is removed on close
      const geometry = await currentGeometry();
      upsertEntry(windowLabel, { sessionKeys, geometry });
    };
    const persistDebounced = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void persist(), 400);
    };

    void persist();
    getCurrentWindow().onMoved(persistDebounced).then((fn) => { unMoved = fn; });
    getCurrentWindow().onResized(persistDebounced).then((fn) => { unResized = fn; });
    return () => {
      if (timer) clearTimeout(timer);
      unMoved?.();
      unResized?.();
    };
  }, [isDetached, windowLabel, detachedTabCount]);

  const handleReturnToMain = async () => {
    try {
      await requestTransfer('main', ownedTabIds(), windowLabel);
    } catch {
      // best effort - fall through to close
    }
    forceCloseWindow();
  };
  const handleCloseTerminals = async () => {
    for (const id of ownedTabIds()) {
      try {
        await closeTerminal(id);
      } catch {
        // already gone
      }
    }
    forceCloseWindow();
  };

  useEffect(() => {
    // Guard against a listen()/cleanup race: on effect re-run, cleanup fires
    // before the previous listen()'s Promise resolves, and Tauri would then
    // deliver events to both the old AND new handler until the first unlisten
    // completes. The `cancelled` flag keeps the old handler inert during that
    // overlap so terminal output isn't doubled.
    let cancelled = false;
    let unlistenFn: (() => void) | undefined;
    const outputDecoder = new TextDecoder();
    listen<{ id: string; data: number[]; sequence?: number }>('terminal-output', (event) => {
      if (cancelled) return;
      const { id, data, sequence } = event.payload;
      const bytes = new Uint8Array(data);
      handleTerminalOutput(id, bytes, sequence);
      if (!useTerminalStore.getState().terminals.has(id)) return;

      // Detect loop mode from terminal output
      try {
        const text = outputDecoder.decode(bytes);
        const loopMatch = text.match(/loop\s+(\d+[smh])\s+(.+)/i);
        if (loopMatch) {
          setLoopMode(id, { interval: loopMatch[1], prompt: loopMatch[2] });
        }
      } catch {
        // Ignore decode errors
      }
    }).then((fn) => {
      if (cancelled) fn();
      else unlistenFn = fn;
    });

    return () => {
      cancelled = true;
      unlistenFn?.();
    };
  }, [handleTerminalOutput, setLoopMode]);

  useEffect(() => {
    // Same listen()/cleanup race guard as the terminal-output listener above.
    let cancelled = false;
    let unlistenFn: (() => void) | undefined;
    listen<TerminalMetricsPayload>('terminal-metrics', (event) => {
      if (cancelled) return;
      applyTerminalMetrics(event.payload);
    }).then((fn) => {
      if (cancelled) fn();
      else unlistenFn = fn;
    });
    return () => {
      cancelled = true;
      unlistenFn?.();
    };
  }, [applyTerminalMetrics]);

  const terminalMetrics = useTerminalStore((s) => s.terminalMetrics);
  const budgetWarnedIds = useTerminalStore((s) => s.budgetWarnedIds);
  const markBudgetWarned = useTerminalStore((s) => s.markBudgetWarned);
  const sessionBudgetUsd = useAppStore((s) => s.sessionBudgetUsd);

  useEffect(() => {
    if (sessionBudgetUsd <= 0) return;
    for (const [id, m] of terminalMetrics) {
      if (m.costUsd >= sessionBudgetUsd && !budgetWarnedIds.has(id)) {
        markBudgetWarned(id);
        const inst = useTerminalStore.getState().terminals.get(id);
        const name = inst?.config.nickname || inst?.config.label || id;
        notify(
          'Session over budget',
          `"${name}" reached $${m.costUsd.toFixed(2)} (cap $${sessionBudgetUsd.toFixed(2)}).`,
        );
      }
    }
  }, [terminalMetrics, sessionBudgetUsd, budgetWarnedIds, markBudgetWarned, notify]);

  const closedTerminalConfigs = useRef(new Map<string, TerminalConfig>());

  useEffect(() => useTerminalStore.subscribe((state, previous) => {
    for (const [id, terminal] of previous.terminals) {
      if (!state.terminals.has(id)) {
        closedTerminalConfigs.current.set(id, terminal.config);
      }
    }
    // Keep a bounded fallback for delayed finish events after closing a tab.
    while (closedTerminalConfigs.current.size > 100) {
      const oldest = closedTerminalConfigs.current.keys().next().value;
      if (oldest === undefined) break;
      closedTerminalConfigs.current.delete(oldest);
    }
  }), []);

  // Learn Cards: only the main window generates, so every window reloads on this event.
  useEffect(() => {
    let cancelled = false;
    let unlistenFn: (() => void) | undefined;
    listen<{ terminalId: string; count?: number }>('learn-cards-updated', (event) => {
      if (cancelled) return;
      const { terminalId, count } = event.payload;
      // The main window's generate() already records unseen for its own run.
      void useLearnStore.getState().onCardsUpdated(terminalId, { count, notify: isDetached });
    }).then((fn) => {
      if (cancelled) fn();
      else unlistenFn = fn;
    }).catch(() => {
      // Best-effort refresh; the panel still loads cards when opened.
    });
    return () => {
      cancelled = true;
      unlistenFn?.();
    };
  }, [isDetached]);

  // The backend binds the agent's conversation id after spawn (and on /clear).
  // Mirror it into the store so Fork and other session-id consumers see it.
  useEffect(() => {
    let cancelled = false;
    let unlistenFn: (() => void) | undefined;
    listen<{ id: string; session_id: string }>('terminal-session-bound', (event) => {
      if (cancelled) return;
      useTerminalStore.getState().setSessionId(event.payload.id, event.payload.session_id);
    }).then((fn) => {
      if (cancelled) fn();
      else unlistenFn = fn;
    }).catch(() => {
      // Best-effort: Fork stays disabled until the next restore.
    });
    return () => {
      cancelled = true;
      unlistenFn?.();
    };
  }, []);

  useEffect(() => {
    // Same listen()/cleanup race guard as the other event listeners above.
    let cancelled = false;
    let unlistenFn: (() => void) | undefined;
    listen<{ id: string; exit_code?: number | null }>('terminal-finished', (event) => {
      if (cancelled) return;
      const { id } = event.payload;

      // Get the current terminal name from the store (always up-to-date, even after renames)
      const terminals = useTerminalStore.getState().terminals;
      const terminal = terminals.get(id);
      const config = terminal?.config ?? closedTerminalConfigs.current.get(id);
      closedTerminalConfigs.current.delete(id);
      const name = config?.nickname || config?.label || `Terminal ${id.slice(0, 8)}`;
      const label = config?.nickname && config.label && config.nickname !== config.label
        ? `${name} (${config.label})`
        : name;
      const failed = event.payload.exit_code != null && event.payload.exit_code !== 0;
      const message = failed ? `"${label}" exited with code ${event.payload.exit_code}.` : `"${label}" has finished running.`;

      updateTerminalStatus(id, failed ? 'Error' : 'Stopped');
      triggerChangesRefresh();

      // Notifications + summarization are owned by the main window so torn-off
      // windows don't double-fire them.
      if (isDetached) return;

      // Always show in-app toast
      if (failed) toast.error('Terminal Failed', message);
      else toast.info('Terminal Finished', message);

      // Status-bar unread dot when the user isn't watching.
      if (document.hidden) {
        useAppStore.getState().incrementUnreadNotifications();
      }

      if (notifyOnFinish) {
        notify(failed ? 'Terminal Failed' : 'Terminal Finished', message);
      }

      // Summarize only after explicit consent in Privacy settings.
      (async () => {
        try {
          if (!await invoke<boolean>('get_summary_enabled')) return;
          // Check if we already have a summary
          const existing = await invoke<string | null>('get_session_summary', { terminalId: id });
          if (existing) {
            setSessionSummary(id, existing);
            return;
          }

          // Get the log path for this terminal
          const sessions = await invoke<{ id: number; terminal_id: string; log_path: string | null }[]>('get_session_history');
          const session = sessions.find(s => s.terminal_id === id);
          if (!session?.log_path) return;

          const summary = await invoke<string | null>('summarize_session', { logPath: session.log_path });
          if (summary) {
            await invoke('save_session_summary', { terminalId: id, summary });
            setSessionSummary(id, summary);
          }
        } catch (err) {
          reportInvokeFailure('summarize_session', err);
        }
      })();

      // Learn Cards: best-effort background work. Consent is enforced in Rust,
      // so a no_consent result is silent; generate() records failures in the store.
      if (useAppStore.getState().learnEnabled && shouldAutoLearn(terminal, config)) {
        const goal = useTerminalStore.getState().terminals.get(id)?.sessionContext?.goal;
        useLearnStore.getState().generate(id, { goal, silent: true }).then((res) => {
          if (res?.status === 'ok' && res.cards.length > 0) {
            const n = res.cards.length;
            toast.info('Lessons ready', `${n} lesson${n === 1 ? '' : 's'} from this change`, {
              duration: 8000,
              actions: [{ label: 'Open Learn', variant: 'primary', onClick: () => openLearnFor(id) }],
            });
          }
        }).catch(() => {
          // generate() never throws; this only guards the toast callback.
        });
      }
    }).then((fn) => {
      if (cancelled) fn();
      else unlistenFn = fn;
    });

    return () => {
      cancelled = true;
      unlistenFn?.();
    };
  }, [notifyOnFinish, notify, updateTerminalStatus, setSessionSummary, isDetached]);

  // Restore previous session on startup - show banner instead of silently restoring
  useEffect(() => {
    if (isDetached) return; // detached windows adopt specific tabs, never restore all
    if (showSetup !== false) return;
    if (!restoreSession) return;

    const checkLastSession = async () => {
      try {
        const configs = await invoke<SavedTerminalConfig[] | null>('get_last_session');
        if (!configs || configs.length === 0) return;
        setPendingRestoreConfigs(configs);
        setShowRestoreBanner(true);
      } catch (err) {
        reportInvokeFailure('get_last_session', err);
      }
    };

    checkLastSession();
    // `restoreSession` and `isDetached` are read inside - must be in the deps
    // so a Settings toggle for restoreSession triggers a re-check rather than
    // running against the mount-time snapshot.
  }, [showSetup, restoreSession, isDetached]);

  // Task worktree cleanup: `git worktree prune` in every repo with tasks and
  // forget registry rows whose folder is gone. Orphans that still exist are
  // listed in Settings > Git.
  useEffect(() => {
    if (isDetached) return; // main window owns startup maintenance
    if (showSetup !== false) return;
    invoke<number>('prune_task_worktrees').catch(() => {
      // Best-effort maintenance; internal failures are already reported by
      // the backend's wrap_cmd, and nothing user-visible depends on it.
    });
  }, [showSetup, isDetached]);

  // Auto-save session every 30 seconds
  useEffect(() => {
    if (isDetached) return; // main owns session persistence
    if (showSetup !== false) return;

    const interval = setInterval(() => {
      invoke('save_session_for_restore').catch((err) => {
        reportInvokeFailure('save_session_for_restore', err);
      });
    }, 30000);

    return () => clearInterval(interval);
  }, [showSetup]);

  const handleRestore = async () => {
    if (!pendingRestoreConfigs) return;
    await invoke('clear_last_session');

    // Pre-fetch log content for all terminals in parallel
    const logPromises = pendingRestoreConfigs.map(async (config) => {
      if (!config.id) return null;
      try {
        return await invoke<string | null>('get_session_log', { terminalId: config.id });
      } catch {
        return null;
      }
    });
    const logs = await Promise.all(logPromises);

    // Map each restored terminal's stable key → its new (fresh) tab id, so we
    // can route terminals back into their detached windows below.
    const keyToNewId: Record<string, string> = {};

    // Decide session attachment up-front so no two terminals reattach to the
    // same Claude conversation (same-cwd terminals often carry the same
    // captured session id, and `--continue` always picks the single newest
    // session in a cwd). A duplicate would make everything typed/pasted in
    // one terminal show up in the others after restore.
    const restoreModes = planRestoreModes(pendingRestoreConfigs);
    const layoutKeys = restoreLayoutKeys(pendingRestoreConfigs);

    for (let i = 0; i < pendingRestoreConfigs.length; i++) {
      const config = pendingRestoreConfigs[i];
      try {
        if (config.claude_args[0] === '__shell__') {
          // Plain shell - re-spawn as a main-tab shell. We deliberately don't
          // restore the script-runner sentinel '__script__' here; that's a
          // child terminal owned by its parent and gets recreated on demand.
          const newId = await createShellTerminalTab(
            config.label,
            config.working_directory,
            config.color_tag ?? undefined,
            config.nickname ?? undefined,
          );
          for (const key of layoutKeys[i]) keyToNewId[key] = newId;
        } else if (config.claude_args[0] === '__script__') {
          // Script runner - owned by parent terminal, skip on restore.
          continue;
        } else {
          // Restore semantics (deduped by planRestoreModes):
          //   - resume:   `claude --resume <id>` - exact attach. Claude
          //     redraws the conversation; we suppress the painted log so the
          //     transcript isn't doubled.
          //   - continue: `claude --continue` - newest session in this cwd
          //     (at most ONE terminal per cwd). Same suppression rule.
          //   - fresh:    plain `claude` + painted log. Used for duplicate
          //     session claims - visual context stays, but the terminal gets
          //     its own new conversation instead of hijacking another tab's.
          const target = await restoreTargetFor(config);
          // Agent sessions are keyed by cwd, so a task whose worktree is gone
          // cannot resume its conversation from the repo root: start fresh.
          const mode = target.worktreeMissing ? { kind: 'fresh' as const } : restoreModes[i];
          if (target.worktreeMissing) {
            toast.info('Task worktree missing', `"${config.label}" reopened in the repository instead.`);
          }
          const newId = await createTerminal(
            config.label,
            target.cwd,
            config.claude_args,
            config.env_vars,
            config.color_tag ?? undefined,
            config.nickname ?? undefined,
            mode.kind === 'fresh' ? (logs[i] ?? undefined) : undefined,
            mode.kind === 'resume' ? mode.sessionId : undefined,
            mode.kind === 'continue',
            undefined,
            config.agent,
            config.credential_bindings ?? [],
            target.task,
            { viewMode: viewModeOf(config) },
          );
          for (const key of layoutKeys[i]) keyToNewId[key] = newId;
        }
      } catch (err) {
        toast.error('Could not restore a session', String(err));
        reportInvokeFailure('restore_terminal', err);
      }
    }

    // Reopen detached windows from the saved layout, moving their terminals out
    // of the main window into freshly-created windows at their saved geometry.
    try {
      const entries = getDetachedEntries();
      const routedIds = new Set<string>();
      for (const { label, entry } of entries) {
        const ids = entry.sessionKeys
          .map((k) => keyToNewId[k])
          .filter((x): x is string => !!x && !routedIds.has(x));
        if (ids.length > 0) {
          await restoreDetachedWindow([...new Set(ids)], entry.geometry);
          ids.forEach(id => routedIds.add(id));
        }
        removeEntry(label); // stale label; the reopened window re-persists fresh
      }
    } catch (err) {
      reportInvokeFailure('restore_detached_windows', err);
    }

    // Ghost-pin GC after restore. Restored terminals got fresh UUIDs above,
    // so every id in pinnedTabIds from the previous session is now a ghost.
    // Drop them so the persisted list doesn't grow unbounded across sessions.
    // (Mirrors the mount-time GC - this pass catches the case where restore
    // actually created terminals with new ids that never match the old pins.)
    const { pinnedTabIds, unpinTab } = useAppStore.getState();
    const live = useTerminalStore.getState().terminals;
    const survivors = new Set(filterLivePins(pinnedTabIds, live.keys()));
    for (const id of pinnedTabIds) {
      if (!survivors.has(id)) unpinTab(id);
    }

    toast.success('Session Restored', `${pendingRestoreConfigs.length} terminal${pendingRestoreConfigs.length !== 1 ? 's' : ''} restored.`);
    setShowRestoreBanner(false);
    setPendingRestoreConfigs(null);
  };

  const handleDismissRestore = async () => {
    await invoke('clear_last_session');
    // Drop saved detached-window layout too - nothing was restored to populate them.
    for (const { label } of getDetachedEntries()) removeEntry(label);
    setShowRestoreBanner(false);
    setPendingRestoreConfigs(null);
  };

  // Show loading while checking. Dark to match the splash so there's no white
  // flash before the splash video mounts.
  if (showSetup === null) {
    return (
      <div className="h-screen w-screen bg-[#0a0a12] flex items-center justify-center">
        <div className="text-white/35 text-sm">Loading…</div>
      </div>
    );
  }

  return (
    <div
      // Frameless window (decorations: false, transparent: true): the pixels
      // outside the rounded shape composite against the desktop, so an OUTER
      // 1px hairline (`0 0 0 1px`) landed in the transparent slice around
      // each corner and vanished against a dark desktop - only the top-left
      // stayed visible because the sidebar/titlebar chrome painted a bright
      // top edge inside it. `inset 0 0 0 1px` moves the hairline INSIDE the
      // opaque `--canvas` fill so every corner gets an equal, visible edge
      // in dark and light themes. See #60.
      className="app-root h-screen w-screen flex flex-col overflow-hidden rounded-[var(--radius-window)]"
      style={{ boxShadow: 'inset 0 0 0 1px var(--seam-strong)' }}
    >
      {/* Launch splash - logo reveal video + loading bar, main window only. */}
      <AnimatePresence>
        {showSplash && <Splash onDone={() => setShowSplash(false)} />}
      </AnimatePresence>

      <AnimatePresence>
        {showSetup && (
          <SetupWizard onComplete={() => setShowSetup(false)} />
        )}
      </AnimatePresence>

      {!showSetup && (
        <>
          {!isDetached && <AutoUpdater />}

          {/* Restore Banner (F3) - main window only. Slimmer, icon-led,
              inline-notification style matching IntelliJ's "did you mean" bar. */}
          <AnimatePresence>
            {!isDetached && showRestoreBanner && pendingRestoreConfigs && (
              <motion.div
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: 'auto', opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={{ duration: 0.2 }}
                className="bg-elevation-1 border-b border-seam-strong overflow-hidden"
              >
                <div className="flex items-center gap-3 px-3 py-1.5">
                  <div className="w-5 h-5 rounded-full bg-accent-primary/15 flex items-center justify-center text-accent-primary flex-shrink-0">
                    <History size={11} strokeWidth={2.25} />
                  </div>
                  <p className="text-text-primary text-[12px] flex-1">
                    Restore{' '}
                    <span className="font-semibold text-accent-primary">
                      {pendingRestoreConfigs.length} terminal{pendingRestoreConfigs.length !== 1 ? 's' : ''}
                    </span>
                    {' '}from your previous session?
                  </p>
                  <div className="flex items-center gap-1">
                    <Button variant="primary" size="sm" onClick={handleRestore}>
                      Restore
                    </Button>
                    <Button variant="ghost" size="sm" onClick={handleDismissRestore}>
                      Dismiss
                    </Button>
                  </div>
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          {/* Concentric Toolbar band: the sidebar slab and the content cards
              sit --inset-window from the window edge and from each other, and
              their radius is the window radius minus that inset, so every
              corner nests. TitleBar is one row positioned over the solid
              --h-toolbar band at the top of the cards on the right. */}
          <div className="flex-1 flex overflow-hidden gap-[var(--inset-window)] p-[var(--inset-window)]">
            <AnimatePresence mode="wait">
              {sidebarOpen && (
                <div
                  className="h-full overflow-hidden rounded-[var(--radius-card)] shadow-elevation-3 sidebar-slab flex flex-col transition-all duration-200 ease-out"
                  style={{ width: sidebarCollapsed ? 'var(--w-rail)' : sidebarWidth, flexShrink: 0 }}
                >
                  <SidebarWindowHeader collapsed={sidebarCollapsed} />
                  <div className="flex-1 min-h-0">
                    <Sidebar />
                  </div>
                </div>
              )}
            </AnimatePresence>
            {sidebarOpen && !sidebarCollapsed && (
              <SidebarResizeHandle width={sidebarWidth} onWidthChange={setSidebarWidth} />
            )}

            <div className="relative flex-1 flex gap-[var(--inset-window)] min-w-0">
              <main className="flex-1 flex flex-col overflow-hidden rounded-[var(--radius-card)] bg-elevation-0 shadow-elevation-3 ring-1 ring-inset ring-seam min-w-0">
                {/* Solid toolbar band; TitleBar's controls sit on it, and the
                    content starts below its hairline. */}
                <div className="toolbar-band h-[var(--h-toolbar)] flex-shrink-0" aria-hidden />
                <BrowserWorkspace>
                  <TerminalTabs />
                </BrowserWorkspace>
              </main>

              {/* One contextual inspector replaces the four separate right panels. */}
              <AnimatePresence mode="wait">
                {(changesOpen || workspacesOpen || hintsOpen || (learnOpen && learnEnabled)) && (
                  <div
                    className="h-full overflow-hidden rounded-[var(--radius-card)] shadow-elevation-3 material-lens flex flex-col transition-all duration-150 ease-out"
                    style={{ width: 400 }}
                  >
                    <div className="toolbar-band h-[var(--h-toolbar)] flex-shrink-0" aria-hidden />
                    <div className="flex-1 min-h-0">
                      <Inspector />
                    </div>
                  </div>
                )}
              </AnimatePresence>

              <div className="h-full flex pt-[var(--h-toolbar)]">
                <PreviewPanel />
              </div>

              <TitleBar />
            </div>
          </div>

          {showStatusBar && <StatusBar />}

          <AnimatePresence>
            {settingsOpen && <SettingsWindow />}
            {profileModalOpen && <ProfileModal />}
            {newTerminalModalOpen && <NewTerminalModal />}
            {addAgentOpen && <AddAgentModal key="add-agent" />}
            {addKeyOpen && <AddApiKeyModal key="add-key" />}
            {workspaceModalOpen && <WorkspaceModal />}
            {worktreeModalOpen && <WorktreeModal />}
            {newTaskModalOpen && <NewTaskModal key="new-task" />}
            {newRaceModalOpen && <NewRaceModal key="new-race" />}
            {/* Orchestrations run in the main window only (it answers the planner). */}
            {orchestrateModalOpen && !isDetached && <OrchestrateModal key="orchestrate" />}
            {decideRaceId && <RaceDecideDialog key={`decide-${decideRaceId}`} />}
            {finishTaskTerminalId && <FinishTaskDialog key={`finish-${finishTaskTerminalId}`} />}
            {pushModalOpen && <PushModal />}
            {createPrModalOpen && <CreatePullRequestModal />}
            {ciRepairTerminalId && <CiRepairModal key={`ci-repair-${ciRepairTerminalId}`} sourceId={ciRepairTerminalId} onClose={closeCiRepair} />}
            {sessionHistoryOpen && <SessionHistory />}
            {snippetsModalOpen && <SnippetsModal />}
            {!isDetached && whatsNewOpen && <WhatsNewModal />}
            {claudeConfigOpen && <ClaudeConfigModal />}
            {sessionTimelineOpen && <SessionTimeline />}
            {memoryEditorOpen && <MemoryEditor />}
            {!isDetached && showLoginModal && (
              <LoginModal onClose={() => setShowLoginModal(false)} />
            )}
          </AnimatePresence>
          {commandPaletteOpen && <CommandPalette />}
          <AnimatePresence>
            {globalSearchOpen && <GlobalSearchModal />}
          </AnimatePresence>
          <Suspense fallback={null}>
            {pasteDrawerOpen && <PasteAsFileDrawer />}
            {promptEditorOpen && <PromptEditorDrawer />}
          </Suspense>
        </>
      )}

      {/* Detached-window "ask each time" close dialog */}
      {isDetached && closePrompt && (
        <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/50">
          <div className="bg-bg-elevated ring-1 ring-seam-strong rounded-md p-4 w-[380px]">
            <h3 className="text-text-primary text-[13px] font-semibold mb-1">Close this window?</h3>
            <p className="text-text-tertiary text-[12px] mb-4">
              {detachedTabCount} terminal{detachedTabCount === 1 ? '' : 's'}{' '}
              {detachedTabCount === 1 ? 'is' : 'are'} open here. Return{' '}
              {detachedTabCount === 1 ? 'it' : 'them'} to the main window, or close{' '}
              {detachedTabCount === 1 ? 'it' : 'them'} entirely?
            </p>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setClosePrompt(false)}
                className="px-3 h-8 text-text-secondary hover:text-text-primary hover:bg-fill-hover rounded-md text-[12px] transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={() => { void handleCloseTerminals(); }}
                className="px-3 h-8 bg-red-500 hover:bg-red-600 text-white rounded-md text-[12px] font-medium transition-colors"
              >
                Close terminals
              </button>
              <button
                onClick={() => { void handleReturnToMain(); }}
                className="px-3 h-8 bg-accent-primary hover:bg-accent-secondary text-white rounded-md text-[12px] font-medium transition-colors"
              >
                Return to main
              </button>
            </div>
          </div>
        </div>
      )}

      <InputContextMenu />
      {!isDetached && <QuitDialog />}
      <CloseSessionConfirm />
      <ToastContainer />
    </div>
  );
}

function AppWithBoundary() {
  // The drag-preview overlay boots the same bundle but renders only the
  // floating tab - keep it out of the full app entirely.
  const { mode } = getWindowMode();
  return (
    <ErrorBoundary>
      {mode === 'dragpreview' ? <DragPreview /> : <App />}
    </ErrorBoundary>
  );
}

export default AppWithBoundary;
