import type { SessionState } from './terminalState';

export interface InboxSession {
  id: string;
  /** Process status from the backend (Running, Idle, Stopped, Error). */
  status: string;
  /** Inferred session state from the poller. */
  state: SessionState | undefined;
  /** An unacknowledged alert from the poller (prompt or finished turn). */
  alerting: boolean;
}

export interface InboxSummary {
  /** Sessions blocked on the user, in the order given. */
  needs: string[];
  working: number;
  /** Finished turns the user has not opened yet. */
  review: number;
}

/**
 * Counts for the Switchboard inbox. A session is "needs you" while a prompt
 * is on screen, or while it alerts and keeps redrawing (an Insight-mode
 * session whose TUI repaints a menu reads as busy). A finished turn counts as
 * "to review" until the user opens it.
 */
export function summarizeInbox(sessions: InboxSession[]): InboxSummary {
  const summary: InboxSummary = { needs: [], working: 0, review: 0 };
  for (const s of sessions) {
    if (s.status === 'Stopped' || s.status === 'Error') continue;
    if (s.state === 'waiting' || (s.alerting && s.state === 'busy')) summary.needs.push(s.id);
    else if (s.state === 'busy') summary.working++;
    else if (s.alerting) summary.review++;
  }
  return summary;
}
