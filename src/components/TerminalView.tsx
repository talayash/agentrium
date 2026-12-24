import { useEffect, useRef, useState, useCallback } from 'react';
import { Copy, ClipboardPaste } from 'lucide-react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { SearchAddon } from '@xterm/addon-search';
import { patchSearchRecursion } from '../lib/xtermSearchPatch';
import { WebglAddon } from '@xterm/addon-webgl';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { SerializeAddon } from '@xterm/addon-serialize';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { useTerminalStore } from '../store/terminalStore';
import { useAppStore } from '../store/appStore';
import { toast } from '../store/toastStore';
import { effectiveViewMode } from '../lib/viewMode';
import { focusTerminalInput, inputGoesToPromptBar, promptBarFor } from '../lib/terminalFocus';
import { resolveTerminalTheme } from '../lib/terminalThemes';
import { copyText, readClipboardText } from '../lib/clipboard';
import { trackSelectionText, type SelectionTextTracker } from '../lib/selectionText';
import { reportInvokeFailure } from '../lib/errorReporter';
import { openTerminalLink } from '../lib/terminalLinks';
import { classifyPasteInput } from '../lib/pasteWarning';
import { toBracketedPaste } from '../lib/bracketedPaste';
import { decideCtrlC } from '../lib/ctrlCAction';
import { shiftEnterSequence } from '../lib/shiftEnter';
import { matchesKeyCode } from '../lib/keymap';
import { resolveAppTheme, prefersLightScheme } from '../lib/appTheme';
import { isVisibilityHidden } from '../utils/dragDrop';
import { TerminalSearch } from './TerminalSearch';
import { TerminalStatusBar } from './TerminalStatusBar';
import { InsightLayer } from './insight/InsightLayer';
import { InsightOnlyView } from './insight/InsightOnlyView';
import { trackTerminalScreen } from '../lib/terminalScreen';
import { attachTerminalScrollbar } from './terminalScrollbar';
import '@xterm/xterm/css/xterm.css';

function formatDroppedPath(path: string): string {
  // Strip control characters - macOS/Linux filenames can legally contain
  // newlines, which would otherwise auto-execute whatever follows in the PTY
  // without the user pressing Enter.
  const sanitized = path.replace(/[\x00-\x1f\x7f]/g, '');
  const isWindowsPath = /^([a-zA-Z]:[\\/]|\\\\)/.test(sanitized);
  if (isWindowsPath) {
    // cmd/pwsh don't expand $ or backtick and don't process backslash escapes,
    // so preserve backslashes as path separators and only escape embedded ".
    if (/[\s"'`$&|;<>()*?]/.test(sanitized)) {
      return `"${sanitized.replace(/"/g, '\\"')}"`;
    }
    return sanitized;
  }
  // POSIX path → likely bash/zsh. Single quotes suppress all expansion; an
  // embedded single quote is closed, escaped, and reopened.
  if (/[\s"'`$&|;<>()*?\\]/.test(sanitized)) {
    return `'${sanitized.replace(/'/g, "'\\''")}'`;
  }
  return sanitized;
}

interface TerminalViewProps {
  terminalId: string;
  isVisible?: boolean;
}

export function TerminalView({ terminalId, isVisible = true }: TerminalViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const fontMetricsRef = useRef<string | null>(null);
  const scheduleFitRef = useRef<(() => void) | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const serializeAddonRef = useRef<SerializeAddon | null>(null);
  const [searchVisible, setSearchVisible] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  // Right-click context menu (copy / paste). null when closed; otherwise the
  // viewport coordinates to anchor the menu at and whether a selection exists.
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; hasSelection: boolean } | null>(null);
  // The right-click itself collapses the terminal selection (focus + textarea
  // reposition happen before the `contextmenu` event fires), so by the time the
  // menu reads hasSelection() it's already gone. We snapshot the selection text
  // in the CAPTURE phase of mousedown - before any handler can clear it - and
  // the menu's Copy uses this snapshot instead of a (now-empty) live read.
  const menuSelectionRef = useRef<string>('');
  const selectionTextRef = useRef<SelectionTextTracker | null>(null);
  // Narrow selector - only re-render when THIS terminal's instance changes,
  // not on every output-unread-set update for other terminals.
  const instance = useTerminalStore((s) => s.terminals.get(terminalId));
  // Stable action refs: these are static on the store so pulling them via
  // getState avoids putting them in the effect dep array (which was causing
  // the xterm instance to tear down on every unrelated store update).
  const writeToTerminal = useTerminalStore.getState().writeToTerminal;
  const resizeTerminal = useTerminalStore.getState().resizeTerminal;
  const setXterm = useTerminalStore.getState().setXterm;
  const stashTerminalBuffer = useTerminalStore.getState().stashTerminalBuffer;

  // Terminal appearance settings (issue #21). Scrollback and the Unicode
  // width version need a recreate when they change (xterm caches the buffer
  // at construction, and widths already laid out in it would not reflow), so
  // they're part of the construction effect's dep list. The other six are
  // live-applied in the second effect below.
  const fontFamily = useAppStore((s) => s.terminalFontFamily);
  const fontSize = useAppStore((s) => s.terminalFontSize);
  const lineHeight = useAppStore((s) => s.terminalLineHeight);
  const cursorStyle = useAppStore((s) => s.terminalCursorStyle);
  const cursorBlink = useAppStore((s) => s.terminalCursorBlink);
  const scrollback = useAppStore((s) => s.terminalScrollback);
  const themeName = useAppStore((s) => s.terminalTheme);
  const accentColorHex = useAppStore((s) => s.accentColorHex);
  // App appearance, resolved here (not from the DOM) so the terminal-theme
  // effect re-runs the moment the user flips light/dark and 'auto' follows.
  const themeMode = useAppStore((s) => s.themeMode);
  const effectiveAppTheme = resolveAppTheme(themeMode, prefersLightScheme());
  const scrollbarMode = useAppStore((s) => s.terminalScrollbarMode);
  const legacyUnicodeWidths = useAppStore((s) => s.terminalLegacyUnicodeWidths);

  const toggleSearch = useCallback(() => {
    setSearchVisible(prev => !prev);
  }, []);

  // Snapshot the selection in the capture phase, before the right-click can
  // collapse it. Falls back to a live read for keyboard-invoked menus (Menu
  // key), which fire `contextmenu` with no preceding mousedown.
  const captureSelectionForMenu = useCallback((e: React.MouseEvent) => {
    if (e.button !== 2) return;
    menuSelectionRef.current = selectionTextRef.current?.get() ?? '';
  }, []);

  const openContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    const snapshot = menuSelectionRef.current || selectionTextRef.current?.get() || '';
    menuSelectionRef.current = snapshot;
    setContextMenu({ x: e.clientX, y: e.clientY, hasSelection: snapshot.length > 0 });
  }, []);

  const handleMenuCopy = useCallback(() => {
    const text = menuSelectionRef.current;
    if (text) copyText(text);
    setContextMenu(null);
  }, []);

  const handleMenuPaste = useCallback(async () => {
    setContextMenu(null);
    try {
      const text = await readClipboardText();
      // Must be bracketed: raw multi-line text turns every newline into an
      // Enter, submitting the prompt line by line.
      if (text) await writeToTerminal(terminalId, toBracketedPaste(text));
      terminalRef.current?.focus();
    } catch {
      toast.error('Paste failed', 'Could not read the clipboard.');
    }
  }, [terminalId, writeToTerminal]);

  // Close the context menu on any outside mousedown or Escape.
  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setContextMenu(null); };
    // Bubble-phase mousedown; the menu stops propagation on its own mousedown
    // so clicking a menu item doesn't dismiss before its onClick fires.
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', onKey);
    };
  }, [contextMenu]);

  useEffect(() => {
    if (!containerRef.current || !instance) return;

    // Initial options come from the appStore (issue #21). The first effect
    // owns construction; the second effect below live-applies the six options
    // that don't require a recreate (font, size, line-height, cursor, theme).
    // Scrollback and the Unicode width version DO require a recreate, so
    // they appear in this effect's deps.
    const terminal = new Terminal({
      // Pass the app appearance explicitly rather than letting
      // resolveTerminalTheme fall back to a DOM read: on first mount this
      // effect can run before the effect that stamps data-theme, so an 'auto'
      // terminal would construct with the wrong palette for a frame.
      theme: resolveTerminalTheme(
        useAppStore.getState().terminalTheme,
        useAppStore.getState().accentColorHex,
        resolveAppTheme(useAppStore.getState().themeMode, prefersLightScheme()),
      ),
      fontFamily: useAppStore.getState().terminalFontFamily,
      fontSize: useAppStore.getState().terminalFontSize,
      lineHeight: useAppStore.getState().terminalLineHeight,
      cursorBlink: useAppStore.getState().terminalCursorBlink,
      cursorStyle: useAppStore.getState().terminalCursorStyle,
      cursorWidth: 2,
      allowProposedApi: true,
      scrollback,
      // OSC 8 hyperlinks bypass WebLinksAddon. Without a handler xterm's
      // default confirm()s and then window.open()s ANY scheme inside the
      // webview, so route them through the same http/https-only command.
      linkHandler: {
        activate: (_event, uri) => openTerminalLink(uri),
        allowNonHttpProtocols: false,
      },
    });

    const fitAddon = new FitAddon();
    const webLinksAddon = new WebLinksAddon((_event, uri) => openTerminalLink(uri));
    const searchAddon = new SearchAddon();
    const serializeAddon = new SerializeAddon();

    terminal.loadAddon(fitAddon);
    terminal.loadAddon(webLinksAddon);
    terminal.loadAddon(searchAddon);
    patchSearchRecursion(searchAddon, terminal);
    terminal.loadAddon(serializeAddon);
    searchAddonRef.current = searchAddon;
    fitAddonRef.current = fitAddon;
    serializeAddonRef.current = serializeAddon;

    // Unicode 11 cell widths by default. xterm's built-in tables are
    // Unicode 6, where emoji (🤖 📁 🌿 🧠 ...) are one cell wide, while CLIs
    // like Claude Code (Ink / string-width) lay them out as two. The mismatch
    // shifts the cursor one column per emoji, so in-place redraws (status
    // lines, spinners, progress bars) land in the wrong cells and leave stale
    // glyphs behind. Matches VS Code's default `unicodeVersion: "11"`; the
    // legacy setting keeps Unicode 6 for programs built on old width tables.
    if (!legacyUnicodeWidths) {
      try {
        terminal.loadAddon(new Unicode11Addon());
        terminal.unicode.activeVersion = '11';
      } catch (err) {
        console.warn('Unicode11 addon failed to load:', err);
      }
    }

    terminal.open(containerRef.current);

    const stopTrackingScreen = trackTerminalScreen(terminal);
    const selectionText = trackSelectionText(terminal, containerRef.current);
    selectionTextRef.current = selectionText;
    let fitFrame = 0;
    let disposed = false;
    let sentSize = '';
    const fitAndResize = () => {
      fitFrame = 0;
      if (disposed) return;
      fitAddon.fit();
      const size = `${terminal.cols}x${terminal.rows}`;
      if (size === sentSize) return;
      sentSize = size;
      resizeTerminal(terminalId, terminal.cols, terminal.rows).catch((err) => {
        if (sentSize === size) sentSize = '';
        reportInvokeFailure('resize_terminal', err);
      });
    };
    const scheduleFit = () => {
      if (!fitFrame) fitFrame = requestAnimationFrame(fitAndResize);
    };
    scheduleFitRef.current = scheduleFit;
    // Always synchronize the initial dimensions, even if the first observer
    // notification arrives after fit() has already calculated the same size.
    fitAndResize();

    // Auto-focus so keyboard input works immediately without requiring a click.
    // Insight mode routes to the prompt bar instead (the store xterm is not set
    // yet here, so only the non-insight path focuses this terminal directly).
    if (isVisible) {
      if (inputGoesToPromptBar(terminalId)) focusTerminalInput(terminalId);
      else terminal.focus();
    }

    // Re-focus xterm if its textarea loses focus to nothing (body) or to its
    // OWN canvas - that combo happens in WebView2 after PTY output triggers
    // React re-renders or when the user clicks the terminal canvas directly.
    // We must NOT refocus if focus moved to a sibling terminal's canvas (e.g.
    // the script-child pane), or to any input/textarea elsewhere - otherwise
    // the user can't type into the other terminal.
    const container = containerRef.current;
    const handleBlur = () => {
      requestAnimationFrame(() => {
        // Insight mode with the drawer closed hides this PTY: never pull focus
        // back into it, or keystrokes would reach the agent unseen.
        if (inputGoesToPromptBar(terminalId) || isVisibilityHidden(container)) return;
        const focused = document.activeElement;
        if (!focused || focused === document.body) {
          terminal.focus();
          return;
        }
        if (focused.tagName === 'CANVAS' && container && container.contains(focused)) {
          terminal.focus();
        }
      });
    };
    terminal.textarea?.addEventListener('blur', handleBlur);

    // Copy-on-select: when the user finishes a mouse drag selection and the
    // "Copy on select" setting is on, copy it to the clipboard. We fire on
    // mouseup (drag complete) rather than onSelectionChange so the hidden-
    // textarea fallback in copyText() can't steal focus mid-drag. The setting
    // is read live via getState() so toggling it takes effect without a
    // recreate. Selection is intentionally left intact so the user sees what
    // was copied.
    const handleMouseUp = () => {
      if (useAppStore.getState().terminalCopyOnSelect && terminal.hasSelection()) {
        copyText(selectionText.get());
      }
    };
    container.addEventListener('mouseup', handleMouseUp);

    // The right button belongs to our own context menu, never to the program.
    //
    // Once the running app turns on mouse reporting (Claude Code does), xterm
    // forwards every button press to the PTY as an escape sequence - and the
    // CLI treats a right-click as "paste from the system clipboard", reading
    // the OS clipboard itself. The result was a double action: the clipboard
    // was inserted the instant the menu appeared, before the user picked
    // anything, and choosing Paste then inserted it a second time. Because the
    // CLI does that read natively there is no DOM paste event to intercept, so
    // the only place to stop it is before xterm sees the button.
    //
    // Capture phase on the wrapper runs ahead of xterm's own listener (bound on
    // the inner .xterm element), so this keeps the press away from the PTY
    // while leaving left-button selection and drag untouched. Shift+right-click
    // already bypassed mouse reporting inside xterm, which is how this was
    // isolated.
    const swallowRightButton = (e: MouseEvent) => {
      if (e.button === 2) e.stopPropagation();
    };
    container.addEventListener('mousedown', swallowRightButton, true);
    container.addEventListener('mouseup', swallowRightButton, true);

    // Handle Ctrl+C (copy) and Ctrl+V (paste) keyboard shortcuts.
    //
    // Letter accelerators use `matchesKeyCode` (from lib/keymap.ts) so they
    // still fire under non-Latin keyboard layouts (Hebrew/Cyrillic/Arabic/...).
    // `KeyboardEvent.key` returns the LOCALIZED character produced by the
    // physical key - on Hebrew, physical V yields `e.key === 'ה'`, so a
    // `key === 'v'` comparison never matched, quietly breaking every Ctrl+letter
    // shortcut for those users (see #57). `KeyboardEvent.code` reports the
    // physical key position (`'KeyV'`) regardless of layout, which is what we
    // want. CapsLock no longer needs a `.toLowerCase()` guard for the same
    // reason: `e.code` is case-invariant.
    terminal.attachCustomKeyEventHandler((e: KeyboardEvent) => {
      const isCtrl = e.ctrlKey || e.metaKey;

      // Ctrl+Shift+L is the global insight layer toggle: keep xterm from also
      // sending a form feed to the PTY. The window listener still handles it.
      if (isCtrl && e.shiftKey && !e.altKey && matchesKeyCode(e, 'L')) {
        return false;
      }

      // Ctrl+F: Toggle in-terminal search (Ctrl+Shift+F is reserved for the
      // global file/content search - see useKeyboardShortcuts).
      if (isCtrl && !e.shiftKey && matchesKeyCode(e, 'F') && e.type === 'keydown') {
        e.preventDefault();
        toggleSearch();
        return false;
      }

      if (isCtrl && !e.shiftKey && matchesKeyCode(e, 'C') && e.type === 'keydown') {
        const action = decideCtrlC({
          hasSelection: terminal.hasSelection(),
          copyOnSelect: useAppStore.getState().terminalCopyOnSelect,
        });
        if (action === 'copy') {
          // copyText() falls back to execCommand when navigator.clipboard
          // rejects with "Document is not focused" - which happens in this
          // WebView2 window right after a canvas drag-select.
          copyText(selectionText.get());
          terminal.clearSelection();
          return false; // Prevent xterm from sending \x03
        }
        // Drop a stale selection so the next Ctrl+C isn't ambiguous either,
        // then let xterm send the interrupt.
        terminal.clearSelection();
        return true;
      }

      // Ctrl+V (no Shift): behavior depends on the "Paste shortcut" setting.
      //  - 'ctrl+v'       → let the browser paste natively (fires a paste event
      //                     on xterm's textarea, processed via onData). More
      //                     reliable than the async Clipboard API.
      //  - 'ctrl+shift+v' → plain Ctrl+V should NOT paste; forward the raw
      //                     Ctrl+V control byte (0x16) to the program. Pasting
      //                     is then done via right-click or Ctrl+Shift+V
      //                     ("Paste as file"), which is unaffected here.
      // Ctrl+Shift+V is intentionally not matched here - it's handled by the
      // global shortcut handler.
      if (isCtrl && !e.shiftKey && matchesKeyCode(e, 'V')) {
        if (useAppStore.getState().terminalPasteShortcut === 'ctrl+v') {
          return false;
        }
        if (e.type === 'keydown') {
          e.preventDefault();
          writeToTerminal(terminalId, '\x16').catch((err) => {
            console.error(`Failed to write to terminal ${terminalId}:`, err); reportInvokeFailure('write_to_terminal', err);
          });
        }
        return false;
      }

      // Ctrl+Z: map the familiar desktop "undo" gesture onto Claude Code's
      // actual undo binding. Claude Code binds undo to Ctrl+_ (byte 0x1f), NOT
      // Ctrl+Z - a raw 0x1a is SIGTSTP/suspend and does nothing useful in the
      // prompt. So we send 0x1f. (Also prevents any browser-level undo.)
      if (isCtrl && !e.shiftKey && matchesKeyCode(e, 'Z')) {
        if (e.type === 'keydown') {
          e.preventDefault();
          writeToTerminal(terminalId, '\x1f').catch((err) => {
            console.error(`Failed to write to terminal ${terminalId}:`, err); reportInvokeFailure('write_to_terminal', err);
          });
        }
        return false;
      }

      // Ctrl+Tab / Ctrl+Shift+Tab: tab cycling is an app-global accelerator,
      // handled by the window listener in useKeyboardShortcuts. It never got
      // there before: xterm's keyboard evaluator marks plain Tab as a "cancel"
      // key, which forces preventDefault() + stopPropagation() on xterm's
      // textarea and kills the bubble to window - so Ctrl+Tab did nothing
      // whenever a terminal had focus (i.e. essentially always). Returning
      // false makes xterm bail out of _keyDown *before* that cancel, leaving
      // the event free to bubble. Also stops Ctrl+Shift+Tab (which xterm does
      // not cancel) from leaking a stray \x1b[Z into the PTY.
      //
      // Plain Tab is deliberately untouched - Claude Code needs it for
      // autocomplete and mode switching. `e.key === 'Tab'` is safe across
      // layouts (Tab isn't remapped by non-Latin layouts).
      if (isCtrl && e.key === 'Tab') {
        return false;
      }

      // Shift+Enter: xterm sends a bare CR for it, same as Enter, so Claude
      // Code submitted instead of inserting a newline. See lib/shiftEnter.ts.
      // Swallow keypress/keyup too so xterm never emits its own CR.
      const termConfig = useTerminalStore.getState().terminals.get(terminalId)?.config;
      const newline = shiftEnterSequence(e, termConfig?.agent, termConfig?.claude_args);
      if (newline !== null) {
        if (e.type === 'keydown') {
          e.preventDefault();
          writeToTerminal(terminalId, newline).catch((err) => {
            console.error(`Failed to write to terminal ${terminalId}:`, err); reportInvokeFailure('write_to_terminal', err);
          });
        }
        return false;
      }

      return true;
    });

    // Track time of the last input event so we can identify chunks that arrive
    // as a single block (clipboard paste) vs. interactive typing.
    let lastDataTs: number | null = null;

    const forwardToPty = (data: string) => {
      writeToTerminal(terminalId, data).catch((err) => {
        reportInvokeFailure('write_to_terminal', err);
      });
    };

    terminal.onData((data) => {
      const now = performance.now();
      const msSinceLastInput = lastDataTs === null ? Number.POSITIVE_INFINITY : now - lastDataTs;
      lastDataTs = now;

      // Pull the latest settings each call - these change in Settings without
      // re-rendering this terminal.
      const app = useAppStore.getState();
      const verdict = classifyPasteInput({
        data,
        msSinceLastInput,
        autoDetectEnabled: app.pasteAutoDetectEnabled,
        thresholdBytes: app.pasteAutoDetectThresholdBytes,
        thresholdLines: app.pasteAutoDetectThresholdLines,
      });

      if (verdict.action === 'forward') {
        forwardToPty(data);
        return;
      }

      // Suppress forwarding to PTY; offer the choice via a toast with actions.
      // `warning` (amber) reads as "attention needed" - louder than info blue,
      // which the user said felt easy to miss.
      toast.warning(
        'Large paste detected',
        `${(verdict.bytes / 1024).toFixed(1)} KB · ${verdict.lines} lines - pasting this directly can hang the agent. Save it as a file and reference it instead?`,
        {
          duration: 15000,
          actions: [
            {
              label: 'Save & Reference',
              variant: 'primary',
              onClick: () => {
                useAppStore.getState().openPasteDrawer({
                  content: data,
                  targetTerminalId: terminalId,
                });
              },
            },
            {
              label: 'Paste anyway',
              variant: 'neutral',
              onClick: () => {
                forwardToPty(data);
              },
            },
            {
              label: "Don't ask again",
              variant: 'danger',
              onClick: () => {
                useAppStore.getState().setPasteAutoDetectEnabled(false);
                forwardToPty(data);
              },
            },
          ],
        },
      );
    });

    const resizeObserver = new ResizeObserver(scheduleFit);
    resizeObserver.observe(containerRef.current);

    terminalRef.current = terminal;
    setXterm(terminalId, terminal);

    return () => {
      disposed = true;
      cancelAnimationFrame(fitFrame);
      scheduleFitRef.current = null;
      stopTrackingScreen();
      selectionText.dispose();
      selectionTextRef.current = null;
      resizeObserver.disconnect();
      terminal.textarea?.removeEventListener('blur', handleBlur);
      container.removeEventListener('mouseup', handleMouseUp);
      container.removeEventListener('mousedown', swallowRightButton, true);
      container.removeEventListener('mouseup', swallowRightButton, true);
      // Snapshot the buffer (viewport + scrollback, with colors) before we
      // dispose, so remounting in a different view (tab -> grid/split and back,
      // or a scrollback/bidi settings change) can replay it instead of showing
      // an empty terminal. Serialization is bounded by xterm's scrollback size.
      // Skipped implicitly for terminals being permanently closed - their store
      // instance is already gone, so stashTerminalBuffer is a no-op.
      try {
        const snapshot = serializeAddonRef.current?.serialize();
        if (snapshot) {
          stashTerminalBuffer(terminalId, snapshot);
        }
      } catch {
        /* serialize failed - fall back to an empty terminal on remount */
      }
      searchAddonRef.current = null;
      fitAddonRef.current = null;
      serializeAddonRef.current = null;
      terminalRef.current = null;
      // Clear the store's reference BEFORE disposing so live PTY output can't
      // be written to a disposed terminal (see handleTerminalOutput). Both are
      // synchronous, so no terminal-output callback runs between them.
      setXterm(terminalId, null);
      terminal.dispose();
    };
    // Intentionally omit store action refs from deps - they are stable via
    // getState() and including them caused the xterm instance to be recreated
    // on every unrelated store update. `scrollback` and `legacyUnicodeWidths`
    // ARE in the dep list because xterm caches the buffer at construction and
    // laid-out widths don't reflow - changing either has to recreate the
    // instance.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terminalId, !!instance, toggleSearch, scrollback, legacyUnicodeWidths]);

  // Live-apply the six options that don't require recreate (issue #21).
  // Hidden tabs keep parsing output/history but do not retain a GPU context.
  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal || !isVisible) return;
    let addon: WebglAddon | null = null;
    try {
      addon = new WebglAddon();
      addon.onContextLoss(() => { addon?.dispose(); addon = null; });
      terminal.loadAddon(addon);
    } catch (err) {
      addon?.dispose();
      addon = null;
      console.warn('WebGL renderer unavailable, using DOM fallback:', err);
    }
    return () => { addon?.dispose(); addon = null; };
  }, [isVisible, terminalId, !!instance, scrollback, legacyUnicodeWidths]);

  // After font/size/line-height change, xterm cell metrics shift, so we
  // re-fit and push the new size to the PTY so it knows about the new
  // cols/rows. Cursor + theme are pure visual changes - no resize needed.
  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) return;
    terminal.options.fontFamily = fontFamily;
    terminal.options.fontSize = fontSize;
    terminal.options.lineHeight = lineHeight;
    terminal.options.cursorStyle = cursorStyle;
    terminal.options.cursorBlink = cursorBlink;
    terminal.options.theme = resolveTerminalTheme(themeName, accentColorHex, effectiveAppTheme);
    const metrics = JSON.stringify([fontFamily, fontSize, lineHeight]);
    if (fontMetricsRef.current !== null && fontMetricsRef.current !== metrics) scheduleFitRef.current?.();
    fontMetricsRef.current = metrics;
  }, [fontFamily, fontSize, lineHeight, cursorStyle, cursorBlink, themeName, accentColorHex, effectiveAppTheme, terminalId, resizeTerminal]);

  useEffect(() => {
    const container = containerRef.current;
    const terminal = terminalRef.current;
    if (!container || !terminal || !isVisible) return;
    return attachTerminalScrollbar(container, terminal, scrollbarMode);
  }, [scrollbarMode, terminalId, !!instance, toggleSearch, scrollback, legacyUnicodeWidths, isVisible]);

  // OS → terminal file drag-drop. Tauri intercepts drag events at the window
  // level and delivers physical-pixel positions, so we hit-test against this
  // terminal's bounding rect to route drops in grid mode.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;

    const hitTest = (physX: number, physY: number): boolean => {
      const el = containerRef.current;
      if (!el) return false;
      // Inactive tab terminals are visibility: hidden but keep their layout
      // box, so their rects still cover the drop point - without this check a
      // drop pastes the path into every mounted terminal.
      if (isVisibilityHidden(el)) return false;
      const rect = el.getBoundingClientRect();
      const scale = window.devicePixelRatio || 1;
      const x = physX / scale;
      const y = physY / scale;
      return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
    };

    getCurrentWebview()
      .onDragDropEvent((event) => {
        const payload = event.payload;
        if (payload.type === 'leave') {
          setIsDragOver(false);
          return;
        }
        const inside = hitTest(payload.position.x, payload.position.y);
        if (payload.type === 'enter' || payload.type === 'over') {
          setIsDragOver(inside);
          return;
        }
        if (payload.type === 'drop') {
          setIsDragOver(false);
          if (!inside) return;
          const paths = payload.paths ?? [];
          if (paths.length === 0) return;
          // Insight mode with the drawer closed: the PTY is hidden, so the
          // path goes into the prompt bar draft instead.
          if (inputGoesToPromptBar(terminalId)) {
            promptBarFor(terminalId)?.insertText(paths.map(formatDroppedPath).join(' '));
            return;
          }
          const text = paths.map(formatDroppedPath).join(' ') + ' ';
          useTerminalStore.getState().writeToTerminal(terminalId, text).catch((err) => {
            console.error(`Failed to write dropped paths to terminal ${terminalId}:`, err); reportInvokeFailure('write_to_terminal', err);
          });
          terminalRef.current?.focus();
        }
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch((err) => {
        console.warn('Failed to register drag-drop listener:', err);
      });

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [terminalId]);

  // Render by the effective mode (shells and script children are always CLI,
  // agents without Insight support fall back to Mixed).
  const viewMode = instance ? effectiveViewMode(instance) : 'cli';

  return (
    <div className="h-full w-full bg-bg-primary relative flex flex-col">
      <TerminalSearch
        searchAddon={searchAddonRef.current}
        visible={searchVisible}
        onClose={() => setSearchVisible(false)}
      />
      {viewMode === 'mixed' && <InsightLayer terminalId={terminalId} />}
      {/* The pane owns the size; the xterm container fills it absolutely in
          every mode, so Insight mode and its drawer (an opaque sibling layered
          on top) never change the xterm box and never resize the PTY.
          `isolate` keeps xterm's internal z-indexes below that view. */}
      <div className="flex-1 min-h-0 w-full relative">
        <div
          ref={containerRef}
          data-testid="xterm-container"
          className="absolute inset-0 isolate"
          onMouseDownCapture={captureSelectionForMenu}
          onMouseDown={(e) => { if (e.button !== 2) terminalRef.current?.focus(); }}
          onContextMenu={openContextMenu}
        >
          {isDragOver && (
            <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-accent-primary/10 ring-2 ring-accent-primary/60 ring-inset">
              <div className="bg-bg-primary/90 text-text-primary text-[13px] px-3 py-1.5 rounded-md ring-1 ring-accent-primary/40">
                Drop file to paste path
              </div>
            </div>
          )}
        </div>
        {viewMode === 'insight' && <InsightOnlyView terminalId={terminalId} />}
      </div>
      {contextMenu && (
        <div
          role="menu"
          data-context-menu="terminal"
          className="fixed z-[80] min-w-[160px] material-popover rounded-md py-1 select-none"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            role="menuitem"
            disabled={!contextMenu.hasSelection}
            onClick={handleMenuCopy}
            className={`w-full flex items-center gap-2.5 px-3 py-1.5 text-left text-[12px] transition-colors ${
              contextMenu.hasSelection
                ? 'text-text-primary hover:bg-fill-hover'
                : 'text-text-tertiary/50 cursor-not-allowed'
            }`}
          >
            <span className={contextMenu.hasSelection ? 'text-text-tertiary' : 'opacity-50'}>
              <Copy size={13} strokeWidth={1.75} />
            </span>
            <span className="flex-1">Copy</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={handleMenuPaste}
            className="w-full flex items-center gap-2.5 px-3 py-1.5 text-left text-[12px] text-text-primary hover:bg-fill-hover transition-colors"
          >
            <span className="text-text-tertiary">
              <ClipboardPaste size={13} strokeWidth={1.75} />
            </span>
            <span className="flex-1">Paste</span>
          </button>
        </div>
      )}
      <TerminalStatusBar terminalId={terminalId} />
    </div>
  );
}
