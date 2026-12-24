import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Terminal } from '@xterm/xterm';

// Real xterm on purpose: the bug lives in how it tracks a selection (buffer
// coordinates, not text), which a mocked Terminal would hide.
const copyText = vi.hoisted(() => vi.fn());
vi.mock('../lib/clipboard', () => ({
  copyText: (t: string) => { copyText(t); return Promise.resolve(true); },
  readClipboardText: () => Promise.resolve(''),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: () => Promise.resolve() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: () => Promise.resolve(() => {}) }));
vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({ onDragDropEvent: () => Promise.resolve(() => {}) }),
}));
vi.mock('@xterm/xterm/css/xterm.css', () => ({}));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { activate() {} fit() {} dispose() {} } }));
vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: class { activate() {} onContextLoss() {} dispose() {} } }));
vi.mock('./terminalScrollbar', () => ({ attachTerminalScrollbar: () => () => {} }));
vi.mock('./TerminalSearch', () => ({ TerminalSearch: () => null }));
vi.mock('./TerminalStatusBar', () => ({ TerminalStatusBar: () => null }));

import { TerminalView } from './TerminalView';
import { useTerminalStore } from '../store/terminalStore';
import { useAppStore } from '../store/appStore';

const ID = 't1';
const WANTED = 'text the user wanted';
const RULE = '\u2500'.repeat(60);

const write = (term: Terminal, data: string) =>
  act(() => new Promise<void>((resolve) => term.write(data, resolve)));

async function mount(): Promise<Terminal> {
  render(<TerminalView terminalId={ID} isVisible />);
  await act(async () => {});
  const term = useTerminalStore.getState().terminals.get(ID)?.xterm;
  if (!term) throw new Error('xterm was not mounted');
  await write(term, WANTED);
  return term;
}

// What an agent does when its input box moves: repaint the same row in place.
const redraw = (term: Terminal) => write(term, `\r\x1b[2K${RULE}`);

const pressCtrlC = (term: Terminal) =>
  fireEvent.keyDown(term.textarea!, { key: 'c', code: 'KeyC', keyCode: 67, ctrlKey: true });

beforeEach(() => {
  copyText.mockReset();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  useAppStore.setState({ terminalCopyOnSelect: false });
  useTerminalStore.setState({
    activeTerminalId: ID,
    terminalStates: new Map([[ID, 'idle' as never]]),
    terminals: new Map([[ID, { config: { working_directory: 'C:\\p', view_mode: 'cli', agent: 'claude', status: 'Running' } } as never]]),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('copying a terminal selection after the agent redraws', () => {
  it('Ctrl+C copies the text that was selected, not what was painted over it', async () => {
    const term = await mount();
    term.select(0, 0, WANTED.length);
    await redraw(term);
    pressCtrlC(term);
    expect(copyText).toHaveBeenCalledExactlyOnceWith(WANTED);
    expect(term.hasSelection()).toBe(false);
  });

  it('the right-click menu copies the text that was selected', async () => {
    const term = await mount();
    term.select(0, 0, WANTED.length);
    await redraw(term);
    fireEvent.mouseDown(term.element!, { button: 2 });
    fireEvent.contextMenu(term.element!);
    fireEvent.click(screen.getByText('Copy'));
    expect(copyText).toHaveBeenCalledExactlyOnceWith(WANTED);
  });

  it('selecting the same cells again picks up the new text', async () => {
    const term = await mount();
    term.select(0, 0, WANTED.length);
    await write(term, '\r\x1b[2Kother words painted here');
    // xterm fires no selection change for a drag over identical coordinates.
    fireEvent.mouseDown(term.element!.parentElement!, { button: 0 });
    fireEvent.mouseUp(document, { button: 0 });
    pressCtrlC(term);
    expect(copyText).toHaveBeenCalledExactlyOnceWith('other words painted ');
  });

  it('a new selection replaces the remembered one', async () => {
    const term = await mount();
    term.select(0, 0, WANTED.length);
    term.select(0, 0, 4);
    pressCtrlC(term);
    expect(copyText).toHaveBeenCalledExactlyOnceWith('text');
  });

  it('a cleared selection is forgotten, so Ctrl+C interrupts', async () => {
    const term = await mount();
    term.select(0, 0, WANTED.length);
    term.clearSelection();
    pressCtrlC(term);
    expect(copyText).not.toHaveBeenCalled();
  });
});
