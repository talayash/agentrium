// Limit Guard, pure part: account quota readings, which sessions are stopped
// at a usage limit, and whether a scheduled resume may still be sent.
// The data comes from Rust `usage_limits.rs`.

import type { Terminal } from '@xterm/xterm';
import type { AgentKind } from './agents';

export interface LimitWindow {
  used_percent: number;
  window_minutes: number | null;
  /** Unix seconds. */
  resets_at: number | null;
}

export interface LimitHit {
  /** When the agent was refused, Unix milliseconds. */
  at: number;
  /** Unix seconds; null when waiting does not lift the limit or the time is unknown. */
  resets_at: number | null;
  window_minutes: number | null;
}

export interface SessionLimits {
  /** When the agent reported `windows`, Unix milliseconds. */
  at: number;
  windows: LimitWindow[];
  hit: LimitHit | null;
}

export interface LimitSession {
  id: string;
  agent: AgentKind;
  limits: SessionLimits;
}

export interface AccountReading {
  agent: AgentKind;
  /** Windows that have not reset yet, fullest first. Never empty. */
  windows: LimitWindow[];
}

const isOpen = (w: { resets_at: number | null }, now: number) => w.resets_at === null || w.resets_at * 1000 > now;

/** One quota reading per agent, from whichever of its sessions reported last.
 *  Sessions of one agent are assumed to share an account. */
export function accountReadings(sessions: LimitSession[], now: number): AccountReading[] {
  const newest = new Map<AgentKind, LimitSession>();
  for (const s of sessions) {
    if (s.limits.windows.length === 0) continue;
    const seen = newest.get(s.agent);
    if (!seen || s.limits.at > seen.limits.at) newest.set(s.agent, s);
  }
  return [...newest.values()]
    .map((s) => ({
      agent: s.agent,
      windows: s.limits.windows.filter((w) => isOpen(w, now)).sort((a, b) => b.used_percent - a.used_percent),
    }))
    .filter((r) => r.windows.length > 0);
}

/** Newer quota from another session shows the limit is gone (credits added,
 *  plan upgraded). It must speak about the same window: Claude's quota says
 *  nothing about its per-model limits. */
function lifts(hit: LimitHit, agent: AgentKind, other: LimitSession): boolean {
  if (other.agent !== agent || other.limits.at <= hit.at || other.limits.hit) return false;
  if (hit.window_minutes === null) return agent === 'codex' && other.limits.windows.length > 0;
  return other.limits.windows.some((w) => w.window_minutes === hit.window_minutes && w.used_percent < 100);
}

/** Sessions stopped at a limit that still applies. */
export function limitedSessions(sessions: LimitSession[], now: number): LimitSession[] {
  return sessions.filter((s) => {
    const { hit } = s.limits;
    return !!hit && isOpen(hit, now) && !sessions.some((o) => lifts(hit, s.agent, o));
  });
}

export function percentLeft(w: LimitWindow): number {
  return Math.max(0, Math.min(100, Math.round(100 - w.used_percent)));
}

export function windowLabel(minutes: number | null): string {
  if (minutes === 300) return '5-hour limit';
  if (minutes === 10_080) return 'Weekly limit';
  return 'Usage limit';
}

/** "14:30" today, "Mon 14:30" within a week, else "29 Nov 14:30" (locale formatted). */
export function formatReset(resetsAt: number, now: number): string {
  const d = new Date(resetsAt * 1000);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === new Date(now).toDateString()) return time;
  const day = d.getTime() - now < 6 * 24 * 3600_000
    ? d.toLocaleDateString([], { weekday: 'short' })
    : d.toLocaleDateString([], { day: 'numeric', month: 'short' });
  return `${day} ${time}`;
}

/** Only Codex: Claude Code continues by itself after a reset, and a second
 *  "continue" from here would start an extra turn. */
export function canScheduleResume(s: LimitSession): boolean {
  return s.agent === 'codex' && s.limits.hit?.resets_at != null;
}

export interface ScheduledResume {
  /** Unix seconds of the reset it waits for. */
  resetsAt: number;
  /** Last prompt submission when it was scheduled. A later one means the user
   *  has moved on, so nothing is sent. */
  submittedAt: number | undefined;
}

/** The provider's clock and ours differ a little; do not knock too early. */
export const RESUME_GRACE_MS = 60_000;
/** Later than this (the computer slept through the reset) the user decides. */
export const RESUME_MAX_LATE_MS = 60 * 60_000;

export function resumeDue(r: ScheduledResume, now: number): boolean {
  return now >= r.resetsAt * 1000 + RESUME_GRACE_MS;
}

export interface ResumeCheck {
  running: boolean;
  idle: boolean;
  inputEmpty: boolean;
  submittedAt: number | undefined;
}

/** Why a due resume must not be sent, or null when it is safe. */
export function resumeBlocker(r: ScheduledResume, c: ResumeCheck, now: number): string | null {
  if (!c.running) return 'The session is no longer running.';
  if (c.submittedAt !== r.submittedAt) return 'You used the session after scheduling it.';
  if (now > r.resetsAt * 1000 + RESUME_MAX_LATE_MS) return 'The reset was more than an hour ago.';
  if (!c.idle) return 'The session is busy or waiting for an answer.';
  if (!c.inputEmpty) return 'There is unsent text in the session.';
  return null;
}

/**
 * True only when Codex's input box is on screen and empty: the cursor sits
 * right after the lowest `›`, what follows is blank or the dimmed placeholder,
 * and the row below is blank or the box's rule (a draft can start with an
 * empty line). Anything unexpected counts as not empty, so a resume never
 * wipes or joins the user's text. Layout checked against Codex 0.177.4.
 */
export function codexInputEmpty(term: Terminal): boolean {
  const buf = term.buffer.active;
  const text = (y: number) => buf.getLine(y)?.translateToString(true) ?? '';
  let y = buf.baseY + term.rows - 1;
  while (y >= buf.baseY && !/^\s*›/.test(text(y))) y--;
  if (y < buf.baseY) return false;
  const row = text(y);
  const marker = row.indexOf('›');
  if (buf.baseY + buf.cursorY !== y || buf.cursorX !== marker + 2) return false;
  if (!/^\s*[─━]*\s*$/.test(text(y + 1))) return false;
  const rest = row.slice(marker + 1);
  if (rest.trim() === '') return true;
  return !!buf.getLine(y)?.getCell(marker + 1 + rest.search(/\S/))?.isDim();
}
