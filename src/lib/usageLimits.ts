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
  /** Unix seconds; null when waiting does not lift the limit or the time is unknown. */
  resets_at: number | null;
  window_minutes: number | null;
}

export interface SessionLimits {
  /** When the agent reported it, Unix milliseconds. */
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

/** Sessions stopped at a limit that still applies. A newer quota report from
 *  another session of the same agent (credits added, plan upgraded) clears it. */
export function limitedSessions(sessions: LimitSession[], now: number): LimitSession[] {
  return sessions.filter((s) => {
    const { hit, at } = s.limits;
    if (!hit || !isOpen(hit, now)) return false;
    return !sessions.some((o) => o.agent === s.agent && o.limits.at > at && o.limits.windows.length > 0 && !o.limits.hit);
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
 * True only when Codex's input box is on screen and empty. Its row starts
 * with `›`; an empty box shows a dimmed placeholder there. The lowest such row
 * is the live one (sent prompts above it use the same marker). Anything
 * unexpected counts as not empty, so a resume is never typed onto other text.
 */
export function codexInputEmpty(term: Terminal): boolean {
  const buf = term.buffer.active;
  for (let y = buf.baseY + term.rows - 1; y >= buf.baseY; y--) {
    const line = buf.getLine(y);
    const text = line?.translateToString(true) ?? '';
    if (!line || !/^\s*›/.test(text)) continue;
    const marker = text.indexOf('›');
    const rest = text.slice(marker + 1);
    if (rest.trim() === '') return true;
    const first = marker + 1 + rest.search(/\S/);
    return !!line.getCell(first)?.isDim();
  }
  return false;
}
