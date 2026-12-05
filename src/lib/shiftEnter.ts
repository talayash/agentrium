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
// sequence. They keep xterm's default \r.
//
// Extracted from TerminalView so the rule is unit-testable without an xterm
// instance, in the same spirit as `decideCtrlC`.

import type { AgentKind } from './agents';

export const CLAUDE_NEWLINE_SEQUENCE = '\x1b\r';

type KeyInput = Pick<KeyboardEvent, 'key' | 'shiftKey' | 'ctrlKey' | 'altKey' | 'metaKey' | 'isComposing'>;

export function shiftEnterSequence(e: KeyInput, agent: AgentKind | undefined): string | null {
  if (e.key !== 'Enter' || !e.shiftKey) return null;
  if (e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return null;
  return agent === 'claude' ? CLAUDE_NEWLINE_SEQUENCE : null;
}
