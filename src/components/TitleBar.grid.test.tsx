import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ startDragging: vi.fn() }),
}));
vi.mock('../lib/auth', () => ({
  startOAuthLogin: vi.fn().mockResolvedValue(undefined),
  markAuthPromptSeen: vi.fn().mockResolvedValue(undefined),
  logout: vi.fn().mockResolvedValue(undefined),
  signupCredentials: vi.fn().mockResolvedValue(undefined),
  signinCredentials: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../lib/sync', () => ({
  setSyncEnabled: vi.fn().mockResolvedValue(undefined),
  syncNow: vi.fn(),
  subscribeToSyncEvents: vi.fn().mockResolvedValue(() => {}),
  getSyncEnabled: vi.fn().mockResolvedValue(true),
}));
vi.mock('../lib/errorReporter', () => ({ reportInvokeFailure: vi.fn() }));
vi.mock('./UpdatePill', () => ({ UpdatePill: () => null }));
vi.mock('./titlebar/WaitingPill', () => ({ WaitingPill: () => null }));
vi.mock('./ui/ThemeToggle', () => ({ ThemeToggle: () => null }));
vi.mock('../store/terminalStore', () => {
  const state = { terminals: new Map(), gitInfoCache: new Map(), activeTerminalId: null };
  return { useTerminalStore: Object.assign(() => state, { getState: () => state }) };
});

import { TitleBar } from './TitleBar';
import { useAppStore } from '../store/appStore';

const gridButton = () => screen.getByRole('button', { name: 'Toggle Grid View' });

beforeEach(() => {
  useAppStore.setState({ gridMode: false, gridTerminalIds: [] });
});
afterEach(cleanup);

describe('title bar grid toggle', () => {
  it('sits between Browser and Inspector in the labelled panels group', () => {
    render(<TitleBar />);
    const track = screen.getByRole('group', { name: 'Panels' });
    const buttons = Array.from(track.querySelectorAll('button'));
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual(['Open browser', 'Toggle Grid View', 'Open Inspector']);
    expect(buttons.map((b) => b.textContent)).toEqual(['Browser', 'Grid', 'Inspector']);
  });

  it('reflects and toggles grid mode', () => {
    const toggleGridMode = vi.fn(() => useAppStore.setState({ gridMode: !useAppStore.getState().gridMode }));
    useAppStore.setState({ toggleGridMode });
    render(<TitleBar />);
    expect(gridButton().getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(gridButton());
    expect(toggleGridMode).toHaveBeenCalledTimes(1);
    expect(gridButton().getAttribute('aria-pressed')).toBe('true');
  });

  it('shows how many terminals are in the grid', () => {
    useAppStore.setState({ gridTerminalIds: ['a', 'b'] });
    render(<TitleBar />);
    expect(gridButton().querySelector('.toolbar-toggle-count')?.textContent).toBe('2');
  });

  it('swaps the words for icons when the toolbar is narrow, keeping the names and count', () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(640);
    onTestFinished(() => { width.mockRestore(); vi.unstubAllGlobals(); });
    useAppStore.setState({ gridTerminalIds: ['a', 'b'] });
    render(<TitleBar />);
    const buttons = Array.from(screen.getByRole('group', { name: 'Panels' }).querySelectorAll('button'));
    expect(buttons.map((b) => b.textContent)).toEqual(['', '2', '']);
    expect(buttons.every((b) => b.querySelector('svg'))).toBe(true);
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual(['Open browser', 'Toggle Grid View', 'Open Inspector']);
  });

  it('shows no count chip when the grid is empty', () => {
    render(<TitleBar />);
    expect(gridButton().querySelector('.toolbar-toggle-count')).toBeNull();
  });
});
