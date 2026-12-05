// What Shift+Enter should send to the PTY, or null to let xterm handle it.
//
// xterm.js encodes Enter and Shift+Enter identically (a bare \r), so the
// modifier never reaches the program: in Claude Code, Shift+Enter submitted the
// prompt instead of starting a new line. Claude Code reads ESC+CR (the same
// bytes as Alt/Option+Enter) as "insert newline" - it's what its own
// `/terminal-setup` binds Shift+Enter to in VS Code, which is also xterm.js.
//
// Scoped to Claude Code on purpose: in a plain shell a leading ESC can mean
// "revert line" (PSReadLine), and other agent CLIs don't document the
// sequence. They keep xterm's default \r. Main-tab shells and script runners
// are stored with agent 'claude' too, so `claudeArgs` (the terminal config's
// `claude_args`) is checked for the `__shell__` / `__script__` sentinel.
//
// Extracted from TerminalView so the rule is unit-testable without an xterm
// instance, in the same spirit as `decideCtrlC`.

import type { AgentKind } from './agents';

export const CLAUDE_NEWLINE_SEQUENCE = '\x1b\r';

type KeyInput = Pick<KeyboardEvent, 'key' | 'shiftKey' | 'ctrlKey' | 'altKey' | 'metaKey' | 'isComposing'>;

const NON_AGENT_SENTINELS = ['__shell__', '__script__'];

export function shiftEnterSequence(
  e: KeyInput,
  agent: AgentKind | undefined,
  claudeArgs?: readonly string[],
): string | null {
  if (e.key !== 'Enter' || !e.shiftKey) return null;
  if (e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return null;
  if (agent !== 'claude') return null;
  if (NON_AGENT_SENTINELS.includes(claudeArgs?.[0] ?? '')) return null;
  return CLAUDE_NEWLINE_SEQUENCE;
}
