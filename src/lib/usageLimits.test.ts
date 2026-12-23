import { describe, expect, it } from 'vitest';
import type { Terminal } from '@xterm/xterm';
import {
  accountReadings, canScheduleResume, codexInputEmpty, formatReset, limitedSessions, percentLeft, resumeBlocker, resumeDue,
  RESUME_GRACE_MS, RESUME_MAX_LATE_MS, type LimitSession, type SessionLimits,
} from './usageLimits';

const NOW = new Date(2026, 11, 23, 12, 0).getTime();
const inHours = (h: number) => Math.round(NOW / 1000 + h * 3600);
const session = (id: string, agent: 'codex' | 'claude', limits: Partial<SessionLimits>): LimitSession =>
  ({ id, agent, limits: { at: NOW, windows: [], hit: null, ...limits } });
const win = (used_percent: number, window_minutes: number, hours: number) => ({ used_percent, window_minutes, resets_at: inHours(hours) });

describe('accountReadings', () => {
  it('uses the newest report per agent, fullest window first', () => {
    const r = accountReadings([
      session('old', 'codex', { at: NOW - 5000, windows: [win(90, 300, 1)] }),
      session('new', 'codex', { windows: [win(10, 300, 1), win(38, 10_080, 50)] }),
    ], NOW);
    expect(r).toHaveLength(1);
    expect(r[0].windows.map(percentLeft)).toEqual([62, 90]);
  });
  it('drops windows that already reset', () => {
    expect(accountReadings([session('a', 'codex', { windows: [win(100, 300, -1)] })], NOW)).toEqual([]);
  });
});

describe('limitedSessions', () => {
  const hit = { at: NOW - 1000, resets_at: inHours(2), window_minutes: 300 };
  it('lists a hit until its reset passes', () => {
    const s = [session('a', 'codex', { hit })];
    expect(limitedSessions(s, NOW)).toHaveLength(1);
    expect(limitedSessions(s, NOW + 3 * 3600_000)).toHaveLength(0);
  });
  it('is cleared by newer quota from the same agent only', () => {
    const a = session('a', 'codex', { hit });
    expect(limitedSessions([a, session('b', 'codex', { windows: [win(5, 300, 4)] })], NOW)).toHaveLength(0);
    expect(limitedSessions([a, session('b', 'claude', { windows: [win(5, 300, 4)] })], NOW)).toEqual([a]);
  });
  it('is not cleared by quota for another window, older data, or a model limit', () => {
    const a = session('a', 'claude', { hit });
    expect(limitedSessions([a, session('b', 'claude', { windows: [win(5, 10_080, 4)] })], NOW)).toEqual([a]);
    expect(limitedSessions([a, session('b', 'claude', { at: NOW - 5000, windows: [win(60, 300, 2)] })], NOW)).toEqual([a]);
    const model = session('m', 'claude', { hit: { ...hit, window_minutes: null } });
    expect(limitedSessions([model, session('b', 'claude', { windows: [win(5, 300, 4)] })], NOW)).toEqual([model]);
  });
  it('offers resume to Codex with a known reset only', () => {
    expect(canScheduleResume(session('a', 'codex', { hit }))).toBe(true);
    expect(canScheduleResume(session('a', 'codex', { hit: { at: NOW, resets_at: null, window_minutes: null } }))).toBe(false);
    expect(canScheduleResume(session('a', 'claude', { hit }))).toBe(false);
  });
});

it('adds the day to a reset that is not today', () => {
  expect(formatReset(inHours(2), NOW)).not.toMatch(/ \d{1,2}:\d{2}/);
  expect(formatReset(inHours(48), NOW)).toMatch(/^\S+ .*\d{1,2}:\d{2}/);
});

describe('resumeBlocker', () => {
  const r = { resetsAt: NOW / 1000, submittedAt: 7 };
  const ok = { running: true, idle: true, inputEmpty: true, submittedAt: 7 };
  const at = NOW + RESUME_GRACE_MS;
  it('waits out the grace period', () => {
    expect(resumeDue(r, at - 1)).toBe(false);
    expect(resumeDue(r, at)).toBe(true);
  });
  it('allows only an idle, empty, untouched, running session', () => {
    expect(resumeBlocker(r, ok, at)).toBeNull();
    expect(resumeBlocker(r, { ...ok, running: false }, at)).toMatch(/no longer running/);
    expect(resumeBlocker(r, { ...ok, idle: false }, at)).toMatch(/busy/);
    expect(resumeBlocker(r, { ...ok, inputEmpty: false }, at)).toMatch(/unsent text/);
    expect(resumeBlocker(r, { ...ok, submittedAt: 8 }, at)).toMatch(/used the session/);
    expect(resumeBlocker(r, ok, NOW + RESUME_MAX_LATE_MS + 1)).toMatch(/more than an hour/);
  });
});

describe('codexInputEmpty', () => {
  // Rows as drawn by Codex 0.177.4.
  const RULE = '─'.repeat(40);
  const FOOTER = '  GPT medium · ~/repo';
  const screen = (rows: string[], cursor: [number, number], dimRow = -1) => ({
    rows: rows.length,
    buffer: { active: { baseY: 0, cursorX: cursor[0], cursorY: cursor[1], getLine: (y: number) => rows[y] === undefined ? undefined : ({
      translateToString: () => rows[y], getCell: () => ({ isDim: () => (y === dimRow ? 1 : 0) }),
    }) } },
  }) as unknown as Terminal;
  it('accepts an empty box, with or without the placeholder', () => {
    expect(codexInputEmpty(screen(['› fix it', RULE, '›', RULE, FOOTER], [2, 2]))).toBe(true);
    expect(codexInputEmpty(screen([RULE, '› Ask Codex to do anything', RULE, FOOTER], [2, 1], 1))).toBe(true);
  });
  it('rejects drafts, including one that starts with an empty line', () => {
    expect(codexInputEmpty(screen([RULE, '› my draft', RULE], [10, 1]))).toBe(false);
    expect(codexInputEmpty(screen([RULE, '› my draft', RULE], [2, 1]))).toBe(false);
    expect(codexInputEmpty(screen([RULE, '›', '  my draft', RULE], [10, 2]))).toBe(false);
    expect(codexInputEmpty(screen([RULE, '›', '  my draft', RULE], [2, 1]))).toBe(false);
  });
  it('rejects menus and unknown screens', () => {
    expect(codexInputEmpty(screen(['› 1. Update now', '  2. Skip'], [0, 1]))).toBe(false);
    expect(codexInputEmpty(screen(['$ '], [2, 0]))).toBe(false);
  });
});
