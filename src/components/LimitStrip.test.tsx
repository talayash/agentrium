import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue(null) }));
import { LimitStrip } from './LimitStrip';
import { LimitStatus } from './LimitStatus';
import { followLimitSettings, runDueResume } from '../hooks/useUsageLimits';
import { useTerminalStore } from '../store/terminalStore';
import { useUsageLimitStore } from '../store/usageLimitStore';
import { useAppStore } from '../store/appStore';
import { useToastStore } from '../store/toastStore';

const emptyPrompt = {
  rows: 1,
  buffer: { active: { baseY: 0, cursorX: 2, cursorY: 0, length: 1, getLine: (y: number) => y > 0 ? undefined : ({ isWrapped: false, translateToString: () => '›', getCell: () => undefined }) } },
};
const terminal = (id: string, agent: string) => [id, {
  config: { id, label: `${agent} work`, nickname: null, profile_id: null, working_directory: '/r', claude_args: [], env_vars: {}, created_at: '', status: 'Running', color_tag: null, agent },
  xterm: emptyPrompt, isWorktree: false,
}] as const;
const soon = () => Math.round(Date.now() / 1000) + 3600;
const send = vi.fn().mockResolvedValue(undefined);
const notify = vi.fn().mockResolvedValue(undefined);

beforeEach(() => {
  send.mockClear();
  notify.mockClear();
  useToastStore.setState({ toasts: [] });
  const hit = { at: 1, resets_at: soon(), window_minutes: 300 };
  useTerminalStore.setState({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    terminals: new Map([terminal('x', 'codex'), terminal('c', 'claude')]) as any,
    terminalStates: new Map([['x', 'idle'], ['c', 'idle']]),
    sendKeySequence: send,
  });
  useUsageLimitStore.setState({
    resumes: {},
    byId: {
      x: { at: 1, windows: [{ used_percent: 100, window_minutes: 300, resets_at: soon() }], hit },
      c: { at: 1, windows: [], hit },
    },
  });
});
afterEach(cleanup);

it('offers resume to Codex only, and handoff to both', () => {
  render(<LimitStrip />);
  expect(screen.getAllByRole('button', { name: /^Resume at/ })).toHaveLength(1);
  expect(screen.getAllByRole('button', { name: 'Hand off' })).toHaveLength(2);
});

it('schedules and cancels a resume', () => {
  render(<LimitStrip />);
  fireEvent.click(screen.getByRole('button', { name: /^Resume at/ }));
  expect(useUsageLimitStore.getState().resumes.x).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel resume' }));
  expect(useUsageLimitStore.getState().resumes).toEqual({});
});

it('shows quota only for agents that report it', () => {
  const { container } = render(<LimitStatus />);
  expect(container.textContent).toMatch(/^Codex 0% left · resets/);
});

it('sends continue exactly once after the reset', async () => {
  const resetsAt = Math.round(Date.now() / 1000) - 120;
  useUsageLimitStore.getState().schedule('x', { resetsAt, submittedAt: undefined });
  await runDueResume(notify);
  await runDueResume(notify);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][1]).toContain('continue');
});

it('does nothing before the reset, and tells the user when it is blocked', async () => {
  useUsageLimitStore.getState().schedule('x', { resetsAt: soon(), submittedAt: undefined });
  await runDueResume(notify);
  expect(useUsageLimitStore.getState().resumes.x).toBeTruthy();
  useTerminalStore.setState({ terminalStates: new Map([['x', 'busy']]) });
  await runDueResume(notify, (soon() + 300) * 1000);
  expect(send).not.toHaveBeenCalled();
  expect(notify).toHaveBeenCalledTimes(1);
  expect(useUsageLimitStore.getState().resumes).toEqual({});
});

it('follows the setting when another window turns it off', () => {
  const key = useAppStore.persist.getOptions().name!;
  useAppStore.setState({ usageLimitsEnabled: true });
  followLimitSettings({ key: 'other', newValue: '{"state":{"usageLimitsEnabled":false}}' });
  followLimitSettings({ key, newValue: 'broken' });
  expect(useAppStore.getState().usageLimitsEnabled).toBe(true);
  followLimitSettings({ key, newValue: '{"state":{"usageLimitsEnabled":false}}' });
  expect(useAppStore.getState().usageLimitsEnabled).toBe(false);
});

it('forgets a resume when its session is closed', async () => {
  useUsageLimitStore.getState().schedule('gone', { resetsAt: 1, submittedAt: undefined });
  await runDueResume(notify);
  expect(useUsageLimitStore.getState().resumes).toEqual({});
  expect(notify).not.toHaveBeenCalled();
});
