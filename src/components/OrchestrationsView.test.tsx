import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue(null) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock('../lib/confirmDialog', () => ({ confirmAction: vi.fn().mockResolvedValue(true) }));
import { invoke } from '@tauri-apps/api/core';
import { useTerminalStore } from '../store/terminalStore';
import { OrchestrationsView } from './OrchestrationsView';
import { useAppStore } from '../store/appStore';
import { useOrchestrationStore } from '../store/orchestrationStore';
import type { Orchestration, OrchestrationWorker, WorkerPhase } from '../lib/orchestrator';

function worker(id: string, phase: WorkerPhase, title: string, brief: string): OrchestrationWorker {
  return { id, title, brief, model: null, phase, worktreePath: null, branch: null, error: null, createdAt: new Date().toISOString() };
}

const orch: Orchestration = {
  id: 'o1', title: 'CSV export', goal: 'Add CSV export to reports', repoPath: 'C:\\repo\\app', baseBranch: 'main',
  integrationBranch: 'agentrium/csv-export', integrationWorktree: 'C:\\wt\\csv', workerAgent: 'codex', workerModel: null,
  maxWorkers: 2, qaModels: ['opus', 'sonnet'], qaPhase: 'none', qaRaceId: null, qaError: null,
  workers: [
    worker('w1', 'merged', 'Backend endpoint', 'Add GET /reports.csv'),
    worker('w2', 'queued', 'Export button', 'Add an Export button to the reports page'),
  ],
  createdAt: new Date().toISOString(),
};

beforeEach(() => {
  useOrchestrationStore.setState({ orchestrations: {} });
  useAppStore.setState({ selectedOrchestrationId: null, orchestrateModalOpen: false });
  useTerminalStore.setState({ terminals: new Map() });
});
afterEach(cleanup);

it('shows an empty state that starts a new orchestration', () => {
  render(<OrchestrationsView />);
  fireEvent.click(screen.getByRole('button', { name: /New Orchestration/ }));
  expect(useAppStore.getState().orchestrateModalOpen).toBe(true);
});

it('lists workers with their state and the task each was sent', () => {
  useOrchestrationStore.setState({ orchestrations: { o1: orch } });
  render(<OrchestrationsView />);
  expect(screen.getByRole('heading', { name: 'CSV export' })).toBeTruthy();
  expect(screen.getAllByText('agentrium/csv-export').length).toBeGreaterThan(0);

  const queued = screen.getByRole('article', { name: 'w2: Export button' });
  expect(queued.textContent).toContain('Queued');
  expect(queued.textContent).toContain('Add an Export button to the reports page');
  expect(queued.textContent).not.toContain('Do not push');
  fireEvent.click(screen.getAllByRole('button', { name: /Task sent to worker/ })[0]);
  expect(screen.getByRole('article', { name: 'w2: Export button' }).textContent).toContain('Do not push');

  expect(screen.getByRole('article', { name: 'w1: Backend endpoint' }).textContent).toContain('Merged');
  expect(screen.getByText(/Starts when the planner calls start_qa/)).toBeTruthy();
});

it('offers to restart a planner whose session is gone', () => {
  useOrchestrationStore.setState({ orchestrations: { o1: orch } });
  render(<OrchestrationsView />);
  expect(screen.getByRole('button', { name: /Restart planner/ })).toBeTruthy();
});

it('lowers the open-worker limit from the stepper', () => {
  useOrchestrationStore.setState({ orchestrations: { o1: orch } });
  render(<OrchestrationsView />);
  fireEvent.click(screen.getByRole('button', { name: 'Lower the open-worker limit' }));
  expect(useOrchestrationStore.getState().orchestrations.o1.maxWorkers).toBe(1);
});

it('force stops the planner with its process tree and drops queued workers', async () => {
  const closeTerminal = vi.fn().mockResolvedValue(undefined);
  const planner = { config: { id: 't-planner', working_directory: 'C:\\wt\\csv', task: { plannerOf: 'o1', worktreePath: 'C:\\wt\\csv' } } };
  useTerminalStore.setState({ terminals: new Map([['t-planner', planner as never]]), closeTerminal });
  useOrchestrationStore.setState({ orchestrations: { o1: orch } });
  render(<OrchestrationsView />);
  fireEvent.click(screen.getByRole('button', { name: /^Force stop$/ }));
  await waitFor(() => expect(closeTerminal).toHaveBeenCalledWith('t-planner'));
  expect(invoke).toHaveBeenCalledWith('force_stop_terminal', { id: 't-planner' });
  expect(useOrchestrationStore.getState().orchestrations.o1.workers.find((w) => w.id === 'w2')?.phase).toBe('discarded');
});

it('replaces a running planner with a new one carrying the handoff and the planner link', async () => {
  const closeTerminal = vi.fn().mockResolvedValue(undefined);
  const createTerminal = vi.fn().mockResolvedValue('t-new');
  const planner = { config: { id: 't-planner', working_directory: 'C:\\wt\\csv', claude_args: ['--model', 'opus'], task: { plannerOf: 'o1', worktreePath: 'C:\\wt\\csv' } } };
  useTerminalStore.setState({ terminals: new Map([['t-planner', planner as never]]), closeTerminal, createTerminal });
  useOrchestrationStore.setState({ orchestrations: { o1: orch } });
  render(<OrchestrationsView />);
  fireEvent.click(screen.getByRole('button', { name: /Replace planner/ }));
  await waitFor(() => expect(createTerminal).toHaveBeenCalled());
  expect(invoke).toHaveBeenCalledWith('force_stop_terminal', { id: 't-planner' });
  const [, cwd, args, , , , , , , , agent, , task, options] = createTerminal.mock.calls[0];
  expect([cwd, args, agent, task.plannerOf, task.branch]).toEqual(['C:\\wt\\csv', ['--model', 'opus'], 'claude', 'o1', 'agentrium/csv-export']);
  expect(options.initialPrompt).toContain('taking over as planner');
  expect(options.initialPrompt).toContain('Add CSV export to reports');
});

it('shows the branch to check out and the summary once finished', () => {
  const summary = '# CSV export\n\nWhat was built: the export';
  useOrchestrationStore.setState({ orchestrations: { o1: { ...orch, result: {
    phase: 'finished', branch: 'agentrium/csv-export', summary, error: null, finishedAt: new Date().toISOString(),
  } } } });
  render(<OrchestrationsView />);
  const result = screen.getByRole('region', { name: 'Result' });
  expect(result.textContent).toContain('git checkout agentrium/csv-export');
  expect(result.textContent).toContain('What was built: the export');
  expect(screen.queryByRole('button', { name: /Restart planner|Replace planner/ })).toBeNull();
});

it('force stop also stops drafters and cancels workers still starting', async () => {
  const closeTerminal = vi.fn().mockResolvedValue(undefined);
  const drafter = { config: { id: 't-draft', working_directory: 'C:\\wt\\plan-a', task: { worktreePath: 'C:\\wt\\plan-a' } } };
  useTerminalStore.setState({ terminals: new Map([['t-draft', drafter as never]]), closeTerminal });
  useOrchestrationStore.setState({ orchestrations: { o1: {
    ...orch,
    workers: [...orch.workers, worker('w3', 'launching', 'Starting', 'b')],
    drafts: [{ id: 'A', agent: 'claude', model: null, effort: null, phase: 'drafting', worktreePath: 'C:\\wt\\plan-a', branch: null, plan: null, error: null }],
  } } });
  render(<OrchestrationsView />);
  fireEvent.click(screen.getByRole('button', { name: /^Force stop$/ }));
  await waitFor(() => expect(closeTerminal).toHaveBeenCalledWith('t-draft'));
  const o = useOrchestrationStore.getState().orchestrations.o1;
  expect(o.workers.find((w) => w.id === 'w3')?.phase).toBe('discarded');
  expect(o.drafts?.[0].phase).toBe('failed');
});

it('offers finishing only once no worker is open or queued', () => {
  useOrchestrationStore.setState({ orchestrations: { o1: orch } });
  render(<OrchestrationsView />);
  expect(screen.getByRole('region', { name: 'Finish' }).textContent).toContain('Merge or discard every worker first: w2');
  expect(screen.queryByRole('button', { name: /^Finish$/ })).toBeNull();
});

it('removes an orchestration with no open sessions', async () => {
  useOrchestrationStore.setState({ orchestrations: { o1: orch } });
  render(<OrchestrationsView />);
  expect(screen.queryByRole('button', { name: /^Force stop$/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Remove from list' }));
  await waitFor(() => expect(useOrchestrationStore.getState().orchestrations.o1).toBeUndefined());
});
