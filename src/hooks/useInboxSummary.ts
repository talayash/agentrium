import { useMemo } from 'react';
import { useTerminalStore } from '../store/terminalStore';
import { useSessionAttentionStore } from '../store/sessionAttentionStore';
import { summarizeInbox, type InboxSummary } from '../lib/inbox';

/** Switchboard counts over the agent sessions in the sidebar (no shells or
 *  script runners), in the user's own session order. */
export function useInboxSummary(): InboxSummary {
  const terminals = useTerminalStore((s) => s.terminals);
  const terminalStates = useTerminalStore((s) => s.terminalStates);
  const pending = useSessionAttentionStore((s) => s.pending);
  return useMemo(() => summarizeInbox(
    Array.from(terminals.values())
      .filter((t) => !t.scriptName && !t.scriptParentId && !t.isShellTerminal)
      .map((t) => ({
        id: t.config.id,
        status: t.config.status,
        state: terminalStates.get(t.config.id),
        alerting: pending.has(t.config.id),
      })),
  ), [terminals, terminalStates, pending]);
}
