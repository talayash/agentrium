import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue(null) }));
vi.mock('../lib/tabTransfer', () => ({ createDetachedWindow: vi.fn() }));
import { SessionCards } from './SessionCards';
import { useTerminalStore } from '../store/terminalStore';
import { useAppStore } from '../store/appStore';
import { useSessionAttentionStore } from '../store/sessionAttentionStore';
import { useActivityStore } from '../store/activityStore';

beforeEach(() => {
  useSessionAttentionStore.setState({ pending: new Set(), acknowledged: new Set() });
  useTerminalStore.setState({
    terminals: new Map([['one', {
      config: { id: 'one', label: 'Agentrium 1', nickname: null, profile_id: null, working_directory: '/project', claude_args: [], env_vars: {}, created_at: '', status: 'Running', color_tag: null, agent: 'codex' },
      xterm: null, isWorktree: false,
      sessionContext: { title: 'Fix login redirect', goal: 'Keep users signed in.', latest: 'Checking restart behavior.', updatedAt: '2026-09-15T10:00:00Z', generated: true },
    }]]), activeTerminalId: 'one', unreadTerminalIds: new Set(), gitInfoCache: new Map(), terminalMetrics: new Map(), terminalStates: new Map([['one', 'waiting']]),
  });
  useAppStore.setState({ pinnedTabIds: [], gridTerminalIds: [] });
});
afterEach(cleanup);

describe('session card context', () => {
  it('shows what a working session is doing in place of its folder, on the same row', () => {
    useActivityStore.setState({ activities: new Map([['one', 'Editing auth.rs']]) });
    useTerminalStore.setState({ terminalStates: new Map([['one', 'busy']]) });
    render(<SessionCards />);
    expect(screen.getByText('Editing auth.rs').getAttribute('title')).toBe('Editing auth.rs in project');
    expect(screen.queryByText('project')).toBeNull();
    act(() => useTerminalStore.getState().setTerminalState('one', 'idle'));
    expect(screen.queryByText('Editing auth.rs')).toBeNull();
    expect(screen.getByText('project')).toBeTruthy();
    useActivityStore.setState({ activities: new Map() });
  });

  it('pulses only while a running session is busy', () => {
    useTerminalStore.setState({ terminalStates: new Map([['one', 'idle']]) });
    render(<SessionCards />);
    expect(screen.getByRole('img', { name: 'Session idle' }).classList.contains('session-busy-dot')).toBe(false);
    act(() => useTerminalStore.getState().setTerminalState('one', 'busy'));
    expect(screen.getByRole('img', { name: 'Working' }).classList.contains('session-busy-dot')).toBe(true);
    act(() => useTerminalStore.getState().setTerminalState('one', 'idle'));
    expect(screen.getByRole('img', { name: 'Session idle' }).classList.contains('session-busy-dot')).toBe(false);
    act(() => {
      useTerminalStore.getState().setTerminalState('one', 'busy');
      const t = useTerminalStore.getState().terminals.get('one')!;
      useTerminalStore.setState({ terminals: new Map([['one', { ...t, config: { ...t.config, status: 'Stopped' } }]]) });
    });
    expect(screen.queryByRole('img', { name: 'Working' })).toBeNull();
  });

  it('highlights a pending prompt and acknowledges it on click', () => {
    useSessionAttentionStore.getState().request('one');
    render(<SessionCards />);
    const card = screen.getByRole('button', { name: 'Agentrium 1' });
    expect(card.classList.contains('session-needs-attention')).toBe(true);
    expect(screen.getByRole('status').textContent).toBe('Needs your input');
    expect(card.dataset.attention).toBe('input');
    fireEvent.click(card);
    expect(screen.queryByText('Needs your input')).toBeNull();
    expect(useSessionAttentionStore.getState().acknowledged.has('one')).toBe(true);
  });

  it('marks a finished turn as ready, not input', () => {
    useTerminalStore.setState({ terminalStates: new Map([['one', 'idle']]) });
    useSessionAttentionStore.getState().request('one');
    render(<SessionCards />);
    expect(screen.getByRole('status').textContent).toBe('Response ready');
    expect(screen.getByRole('button', { name: 'Agentrium 1' }).dataset.attention).toBe('ready');
  });

  it('does not turn ordinary unread output into an input alert', () => {
    useTerminalStore.setState({ activeTerminalId: null, unreadTerminalIds: new Set(['one']) });
    render(<SessionCards />);
    expect(screen.getByLabelText('Unread output')).toBeTruthy();
    expect(screen.queryByText('Needs your input')).toBeNull();
  });
  it('keeps the original name when no context is available', () => {
    const terminal = useTerminalStore.getState().terminals.get('one')!;
    useTerminalStore.setState({ terminals: new Map([['one', { ...terminal, sessionContext: null }]]) });
    render(<SessionCards />);
    expect(screen.getByRole('button', { name: 'Agentrium 1' })).toBeTruthy();
    expect(screen.queryByText('Fix login redirect')).toBeNull();
  });

  it('hides a subtitle identical to the main name', () => {
    const terminal = useTerminalStore.getState().terminals.get('one')!;
    useTerminalStore.getState().setSessionContext('one', { ...terminal.sessionContext!, title: 'Agentrium 1' });
    render(<SessionCards />);
    expect(screen.getAllByText('Agentrium 1')).toHaveLength(1);
  });

  it('shows a stable main title, automatic subtitle and summary on hover', async () => {
    render(<SessionCards />);
    expect(screen.getByRole('button', { name: 'Agentrium 1' })).toBeTruthy();
    fireEvent.mouseEnter(screen.getByText('Fix login redirect'));
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip.textContent).toContain('Goal: Keep users signed in.');
    expect(tooltip.textContent).toContain('Latest: Checking restart behavior.');
  });

  it('preserves a manual rename and offers summary refresh afterward', async () => {
    render(<SessionCards />);
    fireEvent.doubleClick(screen.getByText('Agentrium 1'));
    const input = screen.getByRole('textbox', { name: 'Rename session' });
    fireEvent.change(input, { target: { value: 'Authentication task' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.getByText('Authentication task')).toBeTruthy());
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Authentication task' }));
    expect(screen.getByRole('menuitem', { name: 'Refresh context' })).toBeTruthy();
    expect(screen.getByText('Fix login redirect')).toBeTruthy();
  });
});

describe('session card selection', () => {
  const card = () => screen.getByRole('button', { name: 'Agentrium 1' });
  const stripe = () => card().querySelector('.session-selected-stripe');
  const outline = () => card().querySelector('.session-attention-outline');

  it('marks the selected card with a static stripe on a lighter row, not a border', () => {
    render(<SessionCards />);
    expect(card().dataset.selected).toBe('true');
    expect(stripe()).not.toBeNull();
    expect(card().classList.contains('session-card-selected')).toBe(true);
    expect(card().classList.contains('ring-1')).toBe(false);
    expect(outline()).toBeNull();
  });

  it('shows only the attention outline on an unselected alerting card', () => {
    useTerminalStore.setState({ activeTerminalId: null });
    useSessionAttentionStore.getState().request('one');
    render(<SessionCards />);
    expect(card().dataset.selected).toBeUndefined();
    expect(stripe()).toBeNull();
    expect(outline()).not.toBeNull();
  });

  it('shows the stripe on top of the attention outline when selected and alerting', () => {
    // Happens when the active session alerts while the window is unfocused.
    useSessionAttentionStore.getState().request('one');
    render(<SessionCards />);
    const s = stripe();
    const o = outline();
    expect(s).not.toBeNull();
    expect(o).not.toBeNull();
    expect(o!.compareDocumentPosition(s!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('session list order', () => {
  const session = (id: string, label: string, status = 'Running') => [id, {
    config: { id, label, nickname: null, profile_id: null, working_directory: `/repos/${id}`, claude_args: [], env_vars: {}, created_at: '', status, color_tag: null, agent: 'claude' },
    xterm: null, isWorktree: false,
  }] as const;
  beforeEach(() => {
    useTerminalStore.setState({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      terminals: new Map([session('a', 'Alpha'), session('b', 'Beta'), session('c', 'Gamma'), session('d', 'Delta', 'Stopped')]) as any,
      activeTerminalId: 'b',
      terminalStates: new Map([['a', 'idle'], ['b', 'busy'], ['c', 'waiting'], ['d', 'stopped']]),
    });
  });

  it('keeps one flat list in store order whatever each session is doing', () => {
    const { container } = render(<SessionCards />);
    const order = () => Array.from(container.querySelectorAll('[data-session-card]')).map((el) => el.getAttribute('data-session-card'));
    expect(order()).toEqual(['a', 'b', 'c', 'd']);
    expect(screen.queryAllByRole('heading', { level: 3 })).toEqual([]);
    act(() => {
      useTerminalStore.setState({ terminalStates: new Map([['a', 'busy'], ['b', 'idle'], ['c', 'idle'], ['d', 'stopped']]) });
      useSessionAttentionStore.getState().request('d');
    });
    expect(order()).toEqual(['a', 'b', 'c', 'd']);
  });
});
