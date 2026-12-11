import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue(null) }));
vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn().mockResolvedValue('0.0.0') }));
import { InboxStrip } from './InboxStrip';
import { InboxCounts } from './StatusBar';
import { useTerminalStore } from '../store/terminalStore';
import { useSessionAttentionStore } from '../store/sessionAttentionStore';
import { usePromptMenuStore } from '../store/promptMenuStore';
import { useToastStore } from '../store/toastStore';

/** A fake xterm screen showing `lines`, enough for readBufferTail. */
function screenOf(lines: string[]) {
  return {
    rows: lines.length,
    buffer: { active: { baseY: 0, length: lines.length, getLine: (y: number) => ({ isWrapped: false, translateToString: () => lines[y] ?? '' }) } },
  };
}

const PROMPT = ['Do you want to proceed?', '❯ 1. Yes', '  2. No, and tell Claude what to do (esc)'];
const MENU = { question: 'Do you want to proceed?', options: ['Yes', 'No, and tell Claude what to do (esc)'], cursor: 0 };

const session = (id: string, label: string, lines: string[] | null) => [id, {
  config: { id, label, nickname: null, profile_id: null, working_directory: `/repos/${id}`, claude_args: [], env_vars: {}, created_at: '', status: 'Running', color_tag: null, agent: 'claude' },
  xterm: lines ? screenOf(lines) : null, isWorktree: false,
}] as const;

type Send = (id: string, keys: string[], gapMs?: number) => Promise<void>;
let send: ReturnType<typeof vi.fn<Send>>;

beforeEach(() => {
  send = vi.fn<Send>().mockResolvedValue(undefined);
  useSessionAttentionStore.setState({ pending: new Set(['b']), acknowledged: new Set() });
  usePromptMenuStore.setState({ menus: new Map([['b', MENU]]) });
  useToastStore.setState({ toasts: [] });
  useTerminalStore.setState({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    terminals: new Map([session('a', 'Alpha', []), session('b', 'Beta', PROMPT), session('c', 'Gamma', [])]) as any,
    activeTerminalId: 'a',
    terminalStates: new Map([['a', 'busy'], ['b', 'waiting'], ['c', 'idle']]),
    sendKeySequence: send,
  });
});
afterEach(cleanup);

describe('InboxStrip', () => {
  it('lists waiting sessions with their question and replies', () => {
    render(<InboxStrip />);
    expect(screen.getByRole('heading', { name: /Needs you/ })).toBeTruthy();
    expect(screen.getByText('Do you want to proceed?')).toBeTruthy();
    const group = screen.getByRole('group', { name: 'Reply to Beta' });
    expect(Array.from(group.querySelectorAll('button')).map((b) => b.textContent)).toEqual(MENU.options);
    expect(screen.queryByRole('button', { name: 'Open Alpha' })).toBeNull();
  });

  it('renders nothing when no session waits', () => {
    useTerminalStore.setState({ terminalStates: new Map([['b', 'idle']]) });
    useSessionAttentionStore.setState({ pending: new Set() });
    const { container } = render(<InboxStrip />);
    expect(container.innerHTML).toBe('');
  });

  it('leaves out the session already in front of you', () => {
    useTerminalStore.setState({ activeTerminalId: 'b' });
    const { container } = render(<InboxStrip />);
    expect(container.innerHTML).toBe('');
  });

  it('answers the prompt with arrow keys and Enter when it is still on screen', async () => {
    render(<InboxStrip />);
    fireEvent.click(screen.getByRole('button', { name: 'No, and tell Claude what to do (esc)' }));
    await waitFor(() => expect(send).toHaveBeenCalledWith('b', ['\x1b[B', '\r']));
    expect(useSessionAttentionStore.getState().acknowledged.has('b')).toBe(true);
  });

  it('sends nothing when the prompt on screen has changed', () => {
    const t = useTerminalStore.getState().terminals.get('b')!;
    useTerminalStore.setState({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      terminals: new Map([...useTerminalStore.getState().terminals, ['b', { ...t, xterm: screenOf(['Done.', '❯']) as any }]]),
    });
    render(<InboxStrip />);
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    expect(send).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts.some((x) => x.title === 'The prompt changed')).toBe(true);
  });

  it('opens the session from its row', () => {
    render(<InboxStrip />);
    fireEvent.click(screen.getByRole('button', { name: 'Open Beta' }));
    expect(useTerminalStore.getState().activeTerminalId).toBe('b');
  });

  it('offers no replies for a long menu, only the row', () => {
    usePromptMenuStore.setState({ menus: new Map([['b', { question: 'Pick', options: ['1', '2', '3', '4'], cursor: 0 }]]) });
    render(<InboxStrip />);
    expect(screen.queryByRole('group', { name: 'Reply to Beta' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Open Beta' })).toBeTruthy();
  });
});

describe('InboxCounts', () => {
  it('shows needs you, working and to review, and jumps to the waiting session', () => {
    useSessionAttentionStore.setState({ pending: new Set(['b', 'c']), acknowledged: new Set() });
    render(<InboxCounts />);
    expect(screen.getByText('1 working')).toBeTruthy();
    expect(screen.getByText('1 to review')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '1 needs you' }));
    expect(useTerminalStore.getState().activeTerminalId).toBe('b');
  });

  it('renders nothing with no activity', () => {
    useTerminalStore.setState({ terminalStates: new Map([['a', 'idle'], ['b', 'idle'], ['c', 'idle']]) });
    useSessionAttentionStore.setState({ pending: new Set() });
    const { container } = render(<InboxCounts />);
    expect(container.innerHTML).toBe('');
  });
});
