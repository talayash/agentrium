import { expect, it } from 'vitest';
import { useOrchestrationStore } from './orchestrationStore';
import type { Orchestration } from '../lib/orchestrator';

const base: Orchestration = {
  id: 'o1', title: 'T', goal: 'G', repoPath: '/r', baseBranch: 'main', integrationBranch: 'agentrium/t',
  integrationWorktree: '/wt/t', workerAgent: 'codex', workerModel: null, maxWorkers: 2, qaModels: ['opus', 'sonnet'],
  qaPhase: 'none', qaRaceId: null, qaError: null, workers: [], createdAt: '2026-11-30T00:00:00Z',
};

it('unsticks drafts and finishes cut short by a restart', () => {
  useOrchestrationStore.setState({ orchestrations: { o1: {
    ...base,
    drafts: [
      { id: 'A', agent: 'claude', model: null, effort: null, phase: 'launching', worktreePath: null, branch: null, plan: null, error: null },
      { id: 'B', agent: 'claude', model: null, effort: null, phase: 'collected', worktreePath: null, branch: null, plan: 'p', error: null },
    ],
    result: { phase: 'finishing', branch: 'agentrium/t', summary: null, error: null, finishedAt: null },
  } } });
  useOrchestrationStore.getState().markInterrupted();
  const o = useOrchestrationStore.getState().orchestrations.o1;
  expect(o.drafts?.map((d) => d.phase)).toEqual(['failed', 'collected']);
  expect(o.result?.phase).toBe('failed');
});

it('fails an orchestration whose planner never got its branch, so it does not wait forever', () => {
  useOrchestrationStore.setState({ orchestrations: { o1: { ...base, integrationBranch: '', integrationWorktree: '' } } });
  useOrchestrationStore.getState().markInterrupted();
  const o = useOrchestrationStore.getState().orchestrations.o1;
  expect(o.result?.phase).toBe('failed');
  expect(o.result?.error).toMatch(/Remove it/);
});
