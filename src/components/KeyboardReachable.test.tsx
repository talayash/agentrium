/**
 * Keyboard reachability for controls that used to be click-only divs:
 * the file tree, the bottom-terminal tabs, changelist rows and the empty
 * grid cell. Each must be reachable and operable without a pointer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const invoke = vi.fn();
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...a: unknown[]) => invoke(...a) }));
vi.mock('./TerminalView', () => ({ TerminalView: () => null }));

import { FileTreePanel } from './FileTreePanel';
import { BottomTerminalPane } from './BottomTerminalPane';
import { ChangelistSection } from './ChangelistSection';
import { TerminalGrid } from './TerminalGrid';
import { useAppStore } from '../store/appStore';
import { useTerminalStore, type TerminalConfig } from '../store/terminalStore';

function makeConfig(id: string): TerminalConfig {
  return {
    id,
    label: id,
    nickname: null,
    profile_id: null,
    working_directory: `C:/repos/${id}`,
    claude_args: [],
    env_vars: {},
    created_at: '2026-01-01T00:00:00Z',
    status: 'Running',
    color_tag: null,
    agent: 'claude',
  };
}

const dir = (name: string, isDir: boolean, parent = 'C:/repo') => ({
  name,
  path: `${parent}/${name}`,
  is_dir: isDir,
  is_symlink: false,
  size: 0,
});

beforeEach(() => {
  invoke.mockReset();
  invoke.mockResolvedValue([]);
});
afterEach(cleanup);

describe('FileTreePanel keyboard', () => {
  beforeEach(() => {
    invoke.mockImplementation(async (cmd: string, args?: { path?: string }) => {
      if (cmd !== 'list_directory') return [];
      if (args?.path === 'C:/repo') return [dir('src', true), dir('README.md', false)];
      if (args?.path === 'C:/repo/src') return [dir('main.ts', false, 'C:/repo/src')];
      return [];
    });
    useAppStore.setState({ pinnedRepoPath: 'C:/repo', activeFilePath: null });
    useTerminalStore.setState({ activeTerminalId: null, terminals: new Map() });
  });

  it('is a single Tab stop, and arrows move between rows', async () => {
    render(<FileTreePanel />);
    const tree = await screen.findByRole('tree', { name: 'Files' });
    const rows = await screen.findAllByRole('treeitem');
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.tabIndex === 0)).toHaveLength(1);
    expect(tree.contains(rows[0])).toBe(true);

    rows[0].focus();
    fireEvent.keyDown(rows[0], { key: 'ArrowDown' });
    expect(document.activeElement).toBe(rows[1]);
    fireEvent.keyDown(rows[1], { key: 'Home' });
    expect(document.activeElement).toBe(rows[0]);
  });

  it('ArrowRight expands a folder, ArrowLeft from a child returns to it', async () => {
    render(<FileTreePanel />);
    const [folder] = await screen.findAllByRole('treeitem');
    folder.focus();
    fireEvent.keyDown(folder, { key: 'ArrowRight' });
    await waitFor(() => expect(screen.getAllByRole('treeitem')).toHaveLength(3));
    expect(folder.getAttribute('aria-expanded')).toBe('true');

    fireEvent.keyDown(folder, { key: 'ArrowRight' });
    const child = screen.getByText('main.ts').closest('[role="treeitem"]') as HTMLElement;
    expect(document.activeElement).toBe(child);
    expect(child.getAttribute('aria-level')).toBe('2');

    fireEvent.keyDown(child, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(folder);
  });

  it('Enter on a file opens it', async () => {
    const openFileTab = vi.fn();
    useAppStore.setState({ openFileTab } as never);
    render(<FileTreePanel />);
    const file = (await screen.findByText('README.md')).closest('[role="treeitem"]') as HTMLElement;
    file.focus();
    fireEvent.keyDown(file, { key: 'Enter' });
    expect(openFileTab).toHaveBeenCalledWith('C:/repo/README.md');
  });
});

describe('BottomTerminalPane tabs', () => {
  it('each tab is a button that selects its terminal', () => {
    useTerminalStore.setState({
      terminals: new Map([
        ['sh1', { config: makeConfig('sh1'), xterm: null, isWorktree: false }],
        ['sh2', { config: makeConfig('sh2'), xterm: null, isWorktree: false }],
      ]),
      bottomTerminalIds: ['sh1', 'sh2'],
      activeBottomTerminalId: 'sh1',
    } as never);
    render(<BottomTerminalPane />);
    const second = screen.getByRole('button', { name: /^sh2/ });
    expect(second.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(second);
    expect(useTerminalStore.getState().activeBottomTerminalId).toBe('sh2');
    expect(screen.getByRole('button', { name: 'Close sh2' })).toBeTruthy();
  });
});

describe('ChangelistSection rows', () => {
  it('the file name is a button that toggles the inline diff', () => {
    const setExpandedFile = vi.fn();
    render(
      <ChangelistSection
        repoPath="C:/repo"
        files={[{ path: 'src/a.ts', status: 'modified', staged: false, partial: false }]}
        branch="main" onStage={() => {}} onUnstage={() => {}}
        stagingPaths={new Set()} refreshTrigger={0} expandedFile={null}
        setExpandedFile={setExpandedFile} terminalId="t1" pathOverride={null}
      />,
    );
    const row = screen.getByRole('button', { expanded: false, name: /a\.ts/ });
    fireEvent.click(row);
    expect(setExpandedFile).toHaveBeenCalledWith('src/a.ts');
    expect(screen.getByRole('button', { name: 'Discard all changes in src/a.ts' })).toBeTruthy();
  });
});

describe('TerminalGrid empty cell', () => {
  it('opens the picker from a button, focuses it, and Escape returns focus', async () => {
    useTerminalStore.setState({
      terminals: new Map([['alpha', { config: makeConfig('alpha'), xterm: null, isWorktree: false }]]),
      activeTerminalId: 'alpha',
      unreadTerminalIds: new Set(),
    });
    useAppStore.setState({ gridMode: true, gridTerminalIds: ['alpha'], gridLayout: '1x2', gridFocusedIndex: null, pinnedTabIds: [] });
    render(<TerminalGrid />);
    const add = screen.getByRole('button', { name: 'Add a terminal to the grid' });
    fireEvent.click(add);
    expect(add.getAttribute('aria-expanded')).toBe('true');
    const create = await screen.findByRole('button', { name: /Create New Terminal/ });
    await waitFor(() => expect(document.activeElement).toBe(create));
    fireEvent.keyDown(create, { key: 'Escape' });
    expect(document.activeElement).toBe(add);
    await waitFor(() => expect(screen.queryByRole('button', { name: /Create New Terminal/ })).toBeNull());
  });
});
