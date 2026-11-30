import { describe, expect, it } from 'vitest';
import {
  clampWorkers, defaultWaitTargets, isActive, latestActivity, needsPlanner, nextToStart, nextWorkerId, plannerPrompt, plannerRestartPrompt,
  progressCounts, qaBlockReason, qaPrompt, sortForView, spawnBlockReason, workerBrief, workerReport, workerState,
  drafterPrompt, finishBlockReason, finishSummary, ownedPath, waitReason, waitSecs, autoAcceptArgs, isModelName, neverStarts,
  type Orchestration, type OrchestrationWorker, type WorkerPhase,
} from './orchestrator';

function worker(id: string, phase: WorkerPhase): OrchestrationWorker {
  return {
    id, title: `Task ${id}`, brief: `Do ${id}`, model: null, phase,
    worktreePath: null, branch: null, error: null, createdAt: '2026-11-30T00:00:00Z',
  };
}

function orch(workers: OrchestrationWorker[], over: Partial<Orchestration> = {}): Orchestration {
  return {
    id: 'o1', title: 'Feature', goal: 'Ship the feature\nwith details', repoPath: '/repo', baseBranch: 'master',
    integrationBranch: 'agentrium/feature', integrationWorktree: '/wt/feature', workerAgent: 'codex', workerModel: null,
    maxWorkers: 2, qaModels: ['opus', 'sonnet'], qaPhase: 'none', qaRaceId: null, qaError: null, workers,
    createdAt: '2026-11-30T00:00:00Z', ...over,
  };
}

describe('session limit scheduler', () => {
  it('starts queued workers oldest first, only into free slots', () => {
    const ws = [worker('w1', 'open'), worker('w2', 'queued'), worker('w3', 'queued'), worker('w4', 'queued')];
    expect(nextToStart(ws, 3)).toEqual(['w2', 'w3']);
    expect(nextToStart(ws, 1)).toEqual([]);
  });

  it('counts launching and open workers as slots, finished ones not', () => {
    const ws = [worker('w1', 'launching'), worker('w2', 'merged'), worker('w3', 'failed'), worker('w4', 'queued')];
    expect(nextToStart(ws, 2)).toEqual(['w4']);
    expect(nextToStart([worker('w1', 'open'), worker('w2', 'queued')], 1)).toEqual([]);
  });

  it('clamps the limit to 1-8', () => {
    expect(clampWorkers(0)).toBe(1);
    expect(clampWorkers(20)).toBe(8);
    expect(clampWorkers(Number.NaN)).toBe(3);
    expect(nextToStart([worker('w1', 'queued')], 0)).toEqual(['w1']);
  });
});

describe('worker state', () => {
  it('layers the live terminal state over the open phase', () => {
    expect(workerState(worker('w', 'queued'), 'done')).toBe('queued');
    expect(workerState(worker('w', 'launching'), undefined)).toBe('starting');
    expect(workerState(worker('w', 'open'), 'working')).toBe('working');
    expect(workerState(worker('w', 'open'), undefined)).toBe('starting');
    expect(workerState(worker('w', 'merged'), 'done')).toBe('merged');
  });

  it('wakes the planner only for states it must act on', () => {
    expect(['done', 'needs-input', 'exited', 'error', 'failed'].every((s) => needsPlanner(s as never))).toBe(true);
    expect(['queued', 'starting', 'working', 'merged'].some((s) => needsPlanner(s as never))).toBe(false);
  });

  it('waits by default only on workers still on their way', () => {
    expect(defaultWaitTargets({ w1: 'done', w2: 'working', w3: 'queued', w4: 'merged', w5: 'starting' }))
      .toEqual(['w2', 'w3', 'w5']);
  });

  it('never reuses a worker id', () => {
    expect(nextWorkerId([])).toBe('w1');
    expect(nextWorkerId([worker('w1', 'merged'), worker('w3', 'open')])).toBe('w4');
  });
});

describe('refusals', () => {
  it('refuses spawning after QA started or without a title/brief', () => {
    expect(spawnBlockReason(orch([]), 'A', 'B')).toBeNull();
    expect(spawnBlockReason(orch([], { qaPhase: 'running' }), 'A', 'B')).toMatch(/QA/);
    expect(spawnBlockReason(orch([], { qaPhase: 'failed' }), 'A', 'B')).toBeNull();
    expect(spawnBlockReason(orch([]), ' ', 'B')).toMatch(/title/);
    expect(spawnBlockReason(orch([]), 'x'.repeat(81), 'B')).toMatch(/80/);
    expect(spawnBlockReason(orch([]), 'A', '')).toMatch(/brief/);
  });

  it('refuses QA while workers are open or queued, or nothing merged', () => {
    expect(qaBlockReason(orch([worker('w1', 'merged'), worker('w2', 'open'), worker('w3', 'queued')])))
      .toMatch(/w2, w3/);
    expect(qaBlockReason(orch([worker('w1', 'discarded')]))).toMatch(/Nothing has been merged/);
    expect(qaBlockReason(orch([worker('w1', 'merged')]))).toBeNull();
    expect(qaBlockReason(orch([worker('w1', 'merged')], { qaPhase: 'starting' }))).toMatch(/already/);
  });
});

describe('briefs', () => {
  it('planner prompt carries the goal and the limit', () => {
    const p = plannerPrompt(orch([]));
    expect(p).toContain('Ship the feature');
    expect(p).toContain('up to 2 open at once');
  });

  it('worker brief keeps the task first and forbids pushing', () => {
    const b = workerBrief(orch([]), { brief: 'Add the endpoint' });
    expect(b.startsWith('Add the endpoint')).toBe(true);
    expect(b).toContain('agentrium/feature');
    expect(b).toContain('Ship the feature');
    expect(b).not.toContain('with details');
    expect(b).toMatch(/Do not push/);
  });

  it('QA prompt lists project skills when there are any', () => {
    const withSkills = qaPrompt(orch([]), 'Built X', [{ name: 'verification-loop', description: 'Full checks' }]);
    expect(withSkills).toContain('- verification-loop: Full checks');
    expect(withSkills).toContain('git diff master...HEAD');
    const without = qaPrompt(orch([]), '', []);
    expect(without).not.toContain('Project skills');
    expect(without).toContain('(none given)');
    expect(without).toContain('Run the test suite');
  });
});

describe('orchestrations view', () => {
  it('orders what needs someone first and finished work last', () => {
    const rows = (['merged', 'working', 'needs-input', 'queued', 'done', 'failed'] as const)
      .map((state, i) => ({ id: `w${i}`, state }));
    expect(sortForView(rows).map((r) => r.state)).toEqual(['needs-input', 'failed', 'done', 'working', 'queued', 'merged']);
  });

  it('counts progress buckets and leaves discarded work out', () => {
    expect(progressCounts(['merged', 'done', 'exited', 'needs-input', 'failed', 'working', 'starting', 'queued', 'discarded']))
      .toEqual({ merged: 1, review: 2, attention: 2, working: 2, queued: 1 });
  });

  it('is active while the planner is open or work is in flight', () => {
    expect(isActive(orch([worker('w1', 'merged')]), false)).toBe(false);
    expect(isActive(orch([worker('w1', 'merged')]), true)).toBe(true);
    expect(isActive(orch([worker('w1', 'queued')]), false)).toBe(true);
    expect(isActive(orch([], { qaPhase: 'running' }), false)).toBe(true);
  });

  it('reads the latest activity of the current turn', () => {
    expect(latestActivity([])).toBeNull();
    expect(latestActivity([
      { kind: 'assistant_text', ts: null, text: 'Reading the code\nmore' },
      { kind: 'tool_use', ts: null, id: 't', name: 'Bash', target: 'npm test', input: null },
    ])).toBe('Bash npm test');
    expect(latestActivity([{ kind: 'assistant_text', ts: null, text: 'Done.\nDetails' }])).toBe('Done.');
    expect(latestActivity([
      { kind: 'assistant_text', ts: null, text: 'old' },
      { kind: 'user_prompt', ts: null, text: 'next' },
    ])).toBeNull();
  });
});

describe('report', () => {
  it('reports counts against the limit and the QA phase', () => {
    const o = orch([worker('w1', 'open'), worker('w2', 'queued'), worker('w3', 'merged')], { qaPhase: 'failed', qaError: 'boom' });
    const r = JSON.parse(workerReport(o, [{ id: 'w1', title: 'Task w1', state: 'working' }], 'timed out'));
    expect(r).toMatchObject({ limit: 2, open: 1, queued: 1, note: 'timed out', qa: { phase: 'failed', error: 'boom' } });
    expect(JSON.parse(workerReport(orch([]), [])).qa).toBeUndefined();
  });
});

describe('planner restart', () => {
  it('briefs the new planner with the goal, its branch and the current workers', () => {
    const p = plannerRestartPrompt(orch([]), '{"workers":[{"id":"w1","state":"merged"}]}');
    expect(p).toContain('agentrium/feature');
    expect(p).toContain('Ship the feature');
    expect(p).toContain('"id":"w1"');
    expect(p).toContain('Do not respawn');
  });
});

describe('file ownership and dependencies', () => {
  const own = (id: string, phase: WorkerPhase, files: string[], after?: string[]) => ({ ...worker(id, phase), files, after });

  it('normalises owned paths and cuts globs to their folder', () => {
    expect(ownedPath('./src\\Api/')).toBe('src/api');
    expect(ownedPath('src/ui/*.tsx')).toBe('src/ui');
    expect(ownedPath('**/*.ts')).toBe('');
  });

  it('holds a worker whose files overlap an open one, and one whose dependency is not merged', () => {
    const open = own('w1', 'open', ['src/api']);
    expect(waitReason(own('w2', 'queued', ['src/api/users.ts']), [open])).toMatch(/w1, which owns src\/api/);
    expect(waitReason(own('w2', 'queued', ['src/ui']), [open])).toBeNull();
    expect(waitReason(own('w3', 'queued', ['src/ui'], ['w1']), [open])).toBe('waiting for w1 to merge');
    expect(waitReason(own('w3', 'queued', ['src/ui'], ['w1']), [{ ...open, phase: 'merged' }])).toBeNull();
    expect(waitReason(own('w3', 'queued', [], ['w1']), [{ ...open, phase: 'discarded' }])).toMatch(/never merge/);
  });

  it('skips blocked workers and never starts two that share files in one batch', () => {
    const ws = [
      own('w1', 'queued', ['src/a']),
      own('w2', 'queued', ['src/a/x.ts']),
      own('w3', 'queued', ['src/b'], ['w1']),
      own('w4', 'queued', ['src/c']),
    ];
    expect(nextToStart(ws, 4)).toEqual(['w1', 'w4']);
  });

  it('tells a worker what it owns and which files others are changing', () => {
    const brief = workerBrief(orch([]), { brief: 'Do it', files: ['src/a'] }, [{ id: 'w2', title: 'Other', files: ['src/b'] }]);
    expect(brief).toContain('Files you own: src/a');
    expect(brief).toContain('- w2 (Other): src/b');
    expect(brief).toContain('Needs from others');
  });

  it('refuses an after that names no worker', () => {
    expect(spawnBlockReason(orch([worker('w1', 'open')]), 'T', 'B', ['w9'])).toMatch(/w9/);
  });
});

describe('plan drafts and finish', () => {
  const drafts = [
    { id: 'A', agent: 'claude' as const, model: 'opus', effort: 'high', phase: 'drafting' as const, worktreePath: null, branch: null, plan: null, error: null },
  ];

  it('tells the planner to wait for the drafts and submit a plan', () => {
    const p = plannerPrompt(orch([], { drafts }));
    expect(p).toContain('A: claude opus high effort');
    expect(p).toContain('wait_for_plans');
    expect(p).toContain('submit_plan');
    expect(plannerPrompt(orch([]))).not.toContain('wait_for_plans');
    expect(drafterPrompt(orch([]), { id: 'B' })).toContain('PLAN.md');
  });

  it('finishes only when no worker is open or queued, and only once', () => {
    expect(finishBlockReason(orch([worker('w1', 'open')]))).toMatch(/w1/);
    expect(finishBlockReason(orch([worker('w1', 'merged')]))).toBeNull();
    expect(finishBlockReason(orch([], { result: { phase: 'finished', branch: 'b', summary: null, error: null, finishedAt: null } }))).toMatch(/Already/);
  });

  it('summarises the branch, workers, QA and changed files', () => {
    const s = finishSummary(orch([worker('w1', 'merged')], { qaSummary: 'Built the thing' }), {
      commitsAhead: 3, changedFiles: ['src/a.ts'], qaWinner: 'opus',
    });
    expect(s).toContain('git checkout agentrium/feature');
    expect(s).toContain('3 commits');
    expect(s).toContain('Built the thing');
    expect(s).toContain('- w1 Task w1: merged');
    expect(s).toContain('Winner merged: opus');
    expect(s).toContain('- src/a.ts');
  });
});

describe('wait timeout', () => {
  it('reads timeout_sec like the backend: numbers and numeric strings, rounded and clamped', () => {
    expect(waitSecs(undefined)).toBe(60);
    expect(waitSecs('120')).toBe(120);
    expect(waitSecs(7.6)).toBe(8);
    expect(waitSecs(0)).toBe(5);
    expect(waitSecs(9999)).toBe(120);
    expect(waitSecs('soon')).toBe(60);
    expect(waitSecs('0x10')).toBe(60);
  });
});

describe('after a failed finish', () => {
  const failed = { phase: 'failed' as const, branch: 'b', summary: null, error: 'conflict', finishedAt: null };
  it('lets a replacement planner spawn and rerun QA, but not once finished', () => {
    expect(spawnBlockReason(orch([], { result: failed }), 'Fix', 'Brief')).toBeNull();
    expect(qaBlockReason(orch([worker('w1', 'merged')], { result: failed }))).toBeNull();
    expect(spawnBlockReason(orch([], { result: { ...failed, phase: 'finished' } }), 'Fix', 'Brief')).toMatch(/finished/);
  });
});

describe('auto-accept', () => {
  it("uses each CLI's own auto-approval and never the sandbox-off bypass", () => {
    expect(autoAcceptArgs('claude')).toEqual(['--permission-mode', 'auto']);
    expect(autoAcceptArgs('codex')).toEqual(['--approve-for-me']);
    expect(autoAcceptArgs('custom:x')).toEqual([]);
  });

  it('leaves a mode the session args already choose', () => {
    expect(autoAcceptArgs('claude', ['--permission-mode=acceptEdits'])).toEqual([]);
    expect(autoAcceptArgs('codex', ['-a', 'never'])).toEqual([]);
  });
});

describe('review fixes', () => {
  const dep = (id: string, after: string[]): OrchestrationWorker => ({ ...worker(id, 'queued'), after });

  it('wakes the planner for a queued worker whose dependency can never merge', () => {
    expect(neverStarts(dep('w2', ['w1']), [worker('w1', 'discarded'), dep('w2', ['w1'])])).toBe(true);
    expect(neverStarts(dep('w2', ['w1']), [worker('w1', 'failed'), dep('w2', ['w1'])])).toBe(true);
    expect(neverStarts(dep('w2', ['w1']), [worker('w1', 'open'), dep('w2', ['w1'])])).toBe(false);
    expect(neverStarts(undefined, [])).toBe(false);
  });

  it('refuses an after that names a discarded or failed worker', () => {
    const o = orch([worker('w1', 'discarded'), worker('w2', 'failed'), worker('w3', 'open')]);
    expect(spawnBlockReason(o, 'T', 'B', ['w1'])).toMatch(/never merge/);
    expect(spawnBlockReason(o, 'T', 'B', ['w2'])).toMatch(/never merge/);
    expect(spawnBlockReason(o, 'T', 'B', ['w3'])).toBeNull();
  });

  it('accepts model names and refuses anything that could become another flag', () => {
    for (const ok of ['opus', 'sonnet', 'gpt-5.1-codex', 'claude-opus-4-5[1m]', 'openai/gpt-5', 'o3']) expect(isModelName(ok)).toBe(true);
    for (const bad of ['--permission-mode', '-m', 'opus --x', 'a;b', '', 'x'.repeat(101)]) expect(isModelName(bad)).toBe(false);
  });

  it('names the QA branches it kept when no QA result was merged', () => {
    const text = finishSummary(orch([]), { commitsAhead: 1, changedFiles: [], qaWinner: null, qaKept: ['agentrium/qa-a'] });
    expect(text).toContain('`agentrium/qa-a`');
  });
});
