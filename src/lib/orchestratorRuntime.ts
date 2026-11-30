// Orchestrate mode, live part: answers the planner's tool calls (relayed by
// `orchestrator.rs` as `orchestrator-call` events), launches queued workers
// within the session limit, and starts the QA race. Workers are ordinary
// task worktrees branched from the planner's integration branch, so merging
// one is the existing `finish_task` squash into the planner's worktree.

import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { defaultArgsFor, type AgentKind } from './agents';
import { reportInvokeFailure } from './errorReporter';
import {
  DRAFT_FILE, autoAcceptArgs, clampWorkers, defaultWaitTargets, draftsPending, drafterPrompt,
  finishBlockReason, finishSummary, isModelName, needsPlanner, neverStarts, nextToStart, nextWorkerId, occupiesSlot, plannerPrompt,
  plannerRestartPrompt, plansText, qaBlockReason, qaPrompt, slotsInUse, spawnBlockReason, waitReason, workerBrief,
  waitSecs, workerReport, workerState,
  type Orchestration, type OrchestrationWorker, type PlanDraft, type PlanDrafter, type ProjectSkill, type QaRow,
  type WorkerRow, type WorkerState,
} from './orchestrator';
import {
  abandonRace, argsWithModel, decideRace, getRace, isSettled, launchRace, samePath,
  type ContenderState, type RaceContender,
} from './races';
import {
  commitTaskChanges, finishTask, getTaskStatus, launchTask, needsStaging, resolveLaunchConfig, type TaskInfo, type TaskProfile,
} from './tasks';
import { useAgentRegistryStore } from '../store/agentRegistryStore';
import { terminalsInWorktree } from './worktreeTerminals';
import { useAppStore } from '../store/appStore';
import { useAttentionStore } from '../store/attentionStore';
import { getOrchestration, useOrchestrationStore } from '../store/orchestrationStore';
import { contenderStateFor, useRaceStore } from '../store/raceStore';
import { useTerminalStore } from '../store/terminalStore';
import { toast } from '../store/toastStore';

interface OrchestratorCall {
  call_id: string;
  terminal_id: string;
  orchestration_id: string;
  tool: string;
  args: Record<string, unknown>;
}

const store = () => useOrchestrationStore.getState();
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : []);

/** CLI flags for a reasoning effort. Custom agents have no known flag. */
function effortArgs(agent: AgentKind, effort: string | null | undefined): string[] {
  if (!effort?.trim()) return [];
  if (agent === 'claude') return ['--effort', effort];
  if (agent === 'codex') return ['-c', `model_reasoning_effort=${effort}`];
  return [];
}

/** Launch args for `agent` with `model` (and effort), as a one-off profile;
 *  null keeps the normal defaults. */
function modelProfile(
  agent: AgentKind, model: string | null, repoPath: string, effort?: string | null, autoAccept = false,
): TaskProfile | null {
  const base = defaultArgsFor(agent, useAppStore.getState().defaultAgentArgs);
  const extra = [...effortArgs(agent, effort), ...(autoAccept ? autoAcceptArgs(agent, base) : [])];
  if (!model?.trim() && extra.length === 0) return null;
  const args = [...(model?.trim() ? argsWithModel(base, model) : base), ...extra];
  return { id: '', name: '', working_directory: repoPath, agent, claude_args: [], env_vars: {}, agent_args: { [agent]: args } };
}

function patchDraft(id: string, did: string, p: Partial<PlanDraft>): void {
  const o = getOrchestration(id);
  if (o?.drafts) store().patch(id, { drafts: o.drafts.map((d) => (d.id === did ? { ...d, ...p } : d)) });
}

/** Commit whatever a task worktree has uncommitted, so a merge into or out of
 *  it is never refused for a dirty tree. */
async function commitLeftovers(worktreePath: string, message: string): Promise<void> {
  const status = await getTaskStatus(worktreePath);
  if (status.uncommitted.length > 0) await commitTaskChanges(worktreePath, message);
}

/** Force stop every session in a worktree, then delete it and its branch.
 *  Best effort: used for scratch work (drafts, QA losers) only. */
async function dropWorktree(worktreePath: string): Promise<void> {
  await Promise.all(terminalsInWorktree(worktreePath).map((t) => forceStopSession(t).catch(() => {})));
  await finishTask(worktreePath, { kind: 'discard', confirm_unmerged: true }).catch(() => {});
}

/** Create a terminal without taking focus from the tab the user is on. */
async function inBackground<T>(fn: () => Promise<T>): Promise<T> {
  const before = useTerminalStore.getState().activeTerminalId;
  try {
    return await fn();
  } finally {
    if (before && useTerminalStore.getState().terminals.has(before)) {
      useTerminalStore.getState().setActiveTerminal(before);
    }
  }
}

export function liveWorkerStates(o: Orchestration): Record<string, WorkerState> {
  const { terminals, terminalStates } = useTerminalStore.getState();
  const { items } = useAttentionStore.getState();
  const { seenBusy } = useRaceStore.getState();
  const out: Record<string, WorkerState> = {};
  for (const w of o.workers) {
    const live = w.phase === 'open' && w.worktreePath
      ? contenderStateFor({ worktreePath: w.worktreePath }, terminals, terminalStates, items, {}, seenBusy)
      : undefined;
    out[w.id] = workerState(w, live);
  }
  return out;
}

async function report(id: string, note?: string): Promise<string> {
  const o = getOrchestration(id);
  if (!o) throw new Error('This orchestration no longer exists in Agentrium.');
  const states = liveWorkerStates(o);
  const rows: WorkerRow[] = await Promise.all(o.workers.map(async (w) => {
    const row: WorkerRow = { id: w.id, title: w.title, state: states[w.id] };
    if (w.branch) row.branch = w.branch;
    if (w.error) row.error = w.error;
    if (w.files?.length) row.files = w.files;
    if (w.after?.length) row.after = w.after;
    if (w.phase === 'queued') row.waiting = waitReason(w, o.workers) ?? 'a free slot';
    if (w.phase === 'open' && w.worktreePath) {
      row.worktree = w.worktreePath;
      const s = await getTaskStatus(w.worktreePath).catch(() => null); // stats are optional in a report
      if (s) {
        row.commits_ahead = s.ahead;
        row.uncommitted = s.uncommitted.length;
        row.changed_files = s.changed_files.slice(0, 30);
      }
    }
    return row;
  }));
  return workerReport(o, rows, note, qaRows(o));
}

/** QA contenders as the planner sees them: qa1, qa2 with state and commits. */
function qaRows(o: Orchestration): QaRow[] | undefined {
  const race = o.qaRaceId ? useRaceStore.getState().races[o.qaRaceId] : undefined;
  if (!race || o.qaPhase !== 'running') return undefined;
  const { terminals, terminalStates } = useTerminalStore.getState();
  const { items } = useAttentionStore.getState();
  const { seenBusy } = useRaceStore.getState();
  return race.contenders.map((c, i) => ({
    id: `qa${i + 1}`, model: c.model ?? c.label, worktree: c.worktreePath,
    state: contenderStateFor(c, terminals, terminalStates, items, {}, seenBusy),
  }));
}

/** Launch queued workers into free slots. Safe to call any time. */
export function pump(id: string): void {
  const o = getOrchestration(id);
  if (!o || !o.integrationBranch) return;
  for (const wid of nextToStart(o.workers, o.maxWorkers)) {
    store().patchWorker(id, wid, { phase: 'launching' }); // claimed before any await: no double launch
    void launchWorker(id, wid);
  }
}

async function launchWorker(id: string, wid: string): Promise<void> {
  const o = getOrchestration(id);
  const w = o?.workers.find((x) => x.id === wid);
  if (!o || !w) return;
  try {
    const terminalId = await inBackground(() => launchTask({
      repoPath: o.repoPath,
      title: w.title,
      baseBranch: o.integrationBranch,
      agent: o.workerAgent,
      titleAsPrompt: false,
      promptText: workerBrief(o, w, o.workers.filter((x) => x.id !== w.id && occupiesSlot(x))),
      deliverPromptAtSpawn: true,
      profile: modelProfile(o.workerAgent, w.model ?? o.workerModel, o.repoPath, null, !!o.autoAccept),
    }));
    const task = useTerminalStore.getState().terminals.get(terminalId)?.config.task;
    // Force stopped or removed while starting: drop what was just created.
    if (getOrchestration(id)?.workers.find((x) => x.id === wid)?.phase !== 'launching') {
      if (task) await dropWorktree(task.worktreePath);
      return;
    }
    store().patchWorker(id, wid, { phase: 'open', worktreePath: task?.worktreePath ?? null, branch: task?.branch ?? null });
  } catch (err) {
    // launchTask rolled the worktree back; the planner sees the reason. A
    // worker force stopped meanwhile keeps its 'discarded'.
    if (getOrchestration(id)?.workers.find((x) => x.id === wid)?.phase !== 'launching') return;
    store().patchWorker(id, wid, { phase: 'failed', error: errorText(err) });
    pump(id);
  }
}

/** Force stop every session in a worktree: on Windows a plain close leaves
 *  the agent's children running, which keeps the worktree locked. */
async function stopSessionsIn(worktreePath: string): Promise<void> {
  await Promise.all(terminalsInWorktree(worktreePath).map(forceStopSession));
}

/** Workers being merged or discarded right now: a second finish_worker for
 *  one (parallel calls, a retry after a relay timeout) is refused. */
const finishingWorkers = new Set<string>();

async function spawnWorker(o: Orchestration, args: Record<string, unknown>): Promise<string> {
  const title = str(args.title).trim();
  const brief = str(args.brief);
  const files = strings(args.files);
  const after = strings(args.after);
  const reason = spawnBlockReason(o, title, brief, after);
  if (reason) throw new Error(reason);
  const model = str(args.model).trim();
  if (model && !isModelName(model)) {
    throw new Error(`"${model}" is not a model name. Use a name like opus, sonnet or gpt-5.1-codex, or omit model for the default.`);
  }
  const w: OrchestrationWorker = {
    id: nextWorkerId(o.workers), title, brief, model: model || null, phase: 'queued',
    worktreePath: null, branch: null, error: null, createdAt: new Date().toISOString(),
    ...(files.length ? { files } : {}), ...(after.length ? { after } : {}),
  };
  store().addWorker(o.id, w);
  pump(o.id);
  const now = getOrchestration(o.id) ?? o;
  const queued = now.workers.filter((x) => x.phase === 'queued');
  const position = queued.findIndex((x) => x.id === w.id);
  const mine = now.workers.find((x) => x.id === w.id);
  return JSON.stringify({
    id: w.id,
    state: position >= 0 ? 'queued' : 'starting',
    ...(position >= 0 ? { queue_position: position + 1, waiting: (mine && waitReason(mine, now.workers)) ?? 'a free slot' } : {}),
    open: slotsInUse(now.workers),
    limit: now.maxWorkers,
  });
}

async function waitForWorkers(o: Orchestration, args: Record<string, unknown>): Promise<string> {
  const secs = waitSecs(args.timeout_sec);
  const deadline = Date.now() + secs * 1000;
  const explicit = Array.isArray(args.ids) ? args.ids.filter((x): x is string => typeof x === 'string') : null;
  const unknown = explicit?.filter((x) => !o.workers.some((w) => w.id === x)) ?? [];
  if (unknown.length > 0) throw new Error(`Unknown worker(s): ${unknown.join(', ')}`);
  const targets = explicit && explicit.length > 0 ? explicit : defaultWaitTargets(liveWorkerStates(o));
  if (targets.length === 0) {
    if (o.qaPhase === 'starting' || o.qaPhase === 'running') return waitForQa(o.id, deadline, secs);
    return report(o.id, 'No worker is queued, starting or working: nothing to wait for.');
  }
  for (;;) {
    const now = getOrchestration(o.id);
    if (!now) throw new Error('This orchestration no longer exists in Agentrium.');
    const states = liveWorkerStates(now);
    const ready = targets.filter((t) => needsPlanner(states[t]) || states[t] === 'merged' || states[t] === 'discarded'
      || neverStarts(now.workers.find((w) => w.id === t), now.workers));
    if (ready.length > 0) return report(o.id, `Ready: ${ready.join(', ')}`);
    if (Date.now() >= deadline) return report(o.id, `Nothing finished within ${secs}s. Call wait_for_workers again.`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function finishWorker(o: Orchestration, args: Record<string, unknown>): Promise<string> {
  const w = o.workers.find((x) => x.id === str(args.id));
  if (!w) throw new Error(`Unknown worker: ${str(args.id)}`);
  const action = str(args.action);
  if (action !== 'merge' && action !== 'discard') throw new Error('action must be "merge" or "discard".');
  if (w.phase === 'queued') {
    if (action === 'merge') throw new Error(`${w.id} has not started, so there is nothing to merge.`);
    store().patchWorker(o.id, w.id, { phase: 'discarded' });
    return report(o.id, `${w.id} removed from the queue.`);
  }
  if (w.phase === 'launching') throw new Error(`${w.id} is still starting. Wait for it first.`);
  if (w.phase !== 'open' || !w.worktreePath) throw new Error(`${w.id} is already ${w.phase}.`);
  const key = `${o.id}/${w.id}`;
  if (finishingWorkers.has(key)) throw new Error(`${w.id} is already being finished. Call list_workers in a moment.`);
  finishingWorkers.add(key); // claimed before the first await
  try {
    const wt = w.worktreePath;
    if (action === 'merge') {
      await commitLeftovers(wt, w.title);
      if ((await getTaskStatus(wt)).ahead === 0) {
        throw new Error(`${w.id} has no commits: it changed nothing. Check its session output, then discard it or spawn a clearer task.`);
      }
      // The planner's own uncommitted edits would refuse the merge.
      await commitLeftovers(o.integrationWorktree, `Planner changes before merging ${w.id}`);
      // Merge while the session is open, so a refused merge costs nothing
      // (FinishTaskDialog does the same); cleanup after stopping it.
      const result = await finishTask(wt, { kind: 'merge', mode: 'squash', message: str(args.message).trim() || w.title })
        .catch((err) => {
          throw new Error(`${errorText(err)}\n\n${w.id} stays open. Spawn a follow-up worker that redoes this change on top of the current ${o.integrationBranch} (its brief can point at ${w.branch ?? 'this branch'}), then discard ${w.id}.`);
        });
      // The squash is in: record it before any cleanup, so a failed stop or
      // removal can never leave a merged worker open (and blocking QA).
      store().patchWorker(o.id, w.id, { phase: 'merged' });
      // Best effort from here: a leftover session or worktree only costs
      // resources, and Clean up lists the worktree.
      await Promise.all(terminalsInWorktree(wt).map((t) => forceStopSession(t).catch(() => {})));
      if (!result.worktree_removed) {
        await finishTask(wt, { kind: 'discard', confirm_unmerged: true }).catch(() => {});
      }
    } else {
      await stopSessionsIn(wt);
      await finishTask(wt, { kind: 'discard', confirm_unmerged: true });
      store().patchWorker(o.id, w.id, { phase: 'discarded' });
    }
  } finally {
    finishingWorkers.delete(key);
  }
  pump(o.id);
  return report(o.id, `${w.id} ${action === 'merge' ? `merged into ${o.integrationBranch}` : 'discarded'}.`);
}

async function launchQa(id: string, summary: string): Promise<void> {
  const o = getOrchestration(id);
  if (!o) return;
  try {
    const skills = await invoke<ProjectSkill[]>('list_project_skills', {
      worktreePath: o.integrationWorktree, repoPath: o.repoPath,
    });
    const result = await inBackground(() => launchRace({
      repoPath: o.repoPath,
      title: `QA: ${o.title}`,
      prompt: qaPrompt(o, summary, skills),
      baseBranch: o.integrationBranch,
      contenders: o.qaModels.map((model) => ({ agent: 'claude' as const, model })),
      checkCommand: useAppStore.getState().raceCheckCommands[o.repoPath] ?? null,
    }));
    useRaceStore.getState().upsert(result.race);
    store().patch(id, { qaPhase: 'running', qaRaceId: result.race.id });
    toast.success('QA started', `Two Claude sessions are reviewing "${o.title}". Compare them in the race when they finish.`);
  } catch (err) {
    // Setup failures and git refusals arrive as plain messages; the planner
    // sees this in its next report and can call start_qa again.
    store().patch(id, { qaPhase: 'failed', qaError: errorText(err) });
    toast.error('QA could not start', errorText(err));
  }
}

async function startQa(o: Orchestration, args: Record<string, unknown>): Promise<string> {
  const reason = qaBlockReason(o);
  if (reason) throw new Error(reason);
  store().patch(o.id, { qaPhase: 'starting', qaError: null, qaSummary: str(args.summary) });
  void launchQa(o.id, str(args.summary));
  return `QA is starting: two Claude sessions (${o.qaModels.join(', ')}) in their own worktrees from ${o.integrationBranch}. `
    + 'Call wait_for_workers to wait for them, review both (their worktrees are in the report), then call finish with the better one.';
}

/** Until every QA session has settled, or the deadline. */
async function waitForQa(id: string, deadline: number, secs: number): Promise<string> {
  for (;;) {
    const o = getOrchestration(id);
    if (!o) throw new Error('This orchestration no longer exists in Agentrium.');
    if (o.qaPhase === 'failed') return report(id, 'QA could not start (see qa.error). Call start_qa again, or finish with qa_winner none.');
    // While QA is still being created there are no sessions to look at yet.
    const rows = o.qaPhase === 'running' ? qaRows(o) ?? [] : [];
    if (rows.some((r) => r.state === 'needs-input')) return report(id, 'A QA session needs input: the user has to answer it in its tab.');
    if (rows.length > 0 && rows.every((r) => isSettled(r.state))) {
      return report(id, 'Both QA sessions are done. Review their worktrees, then call finish with qa_winner qa1, qa2 or none.');
    }
    if (Date.now() >= deadline) {
      return report(id, `QA still ${o.qaPhase === 'starting' ? 'being set up' : 'running'} after ${secs}s. Call wait_for_workers again.`);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

// --- Plan drafts --------------------------------------------------------------

async function launchDraft(id: string, did: string): Promise<void> {
  const o = getOrchestration(id);
  const d = o?.drafts?.find((x) => x.id === did);
  if (!o || !d) return;
  try {
    const terminalId = await inBackground(() => launchTask({
      repoPath: o.repoPath,
      title: `${o.title} plan ${d.id}`,
      baseBranch: o.integrationBranch,
      agent: d.agent,
      titleAsPrompt: false,
      promptText: drafterPrompt(o, d),
      deliverPromptAtSpawn: true,
      profile: modelProfile(d.agent, d.model, o.repoPath, d.effort, !!o.autoAccept),
    }));
    const task = useTerminalStore.getState().terminals.get(terminalId)?.config.task;
    // Stopped while starting (submit_plan, force stop, removal): drop it.
    if (getOrchestration(id)?.drafts?.find((x) => x.id === did)?.phase !== 'launching') {
      if (task) await dropWorktree(task.worktreePath);
      return;
    }
    patchDraft(id, did, { phase: 'drafting', worktreePath: task?.worktreePath ?? null, branch: task?.branch ?? null });
  } catch (err) {
    // A draft stopped meanwhile keeps the reason it was stopped.
    if (getOrchestration(id)?.drafts?.find((x) => x.id === did)?.phase === 'launching') {
      patchDraft(id, did, { phase: 'failed', error: errorText(err) });
    }
  }
}

export function draftState(d: PlanDraft): WorkerState {
  if (d.phase === 'launching') return 'starting';
  if (d.phase !== 'drafting' || !d.worktreePath) return d.phase === 'collected' ? 'done' : 'failed';
  const { terminals, terminalStates } = useTerminalStore.getState();
  return contenderStateFor({ worktreePath: d.worktreePath }, terminals, terminalStates,
    useAttentionStore.getState().items, {}, useRaceStore.getState().seenBusy);
}

/** Read a settled draft's PLAN.md (by task registry, so it works after its
 *  session exited), then drop its session and worktree. Without a plan the
 *  worktree is kept for the user to look at. */
async function collectDraft(id: string, d: PlanDraft): Promise<void> {
  if (!d.worktreePath) return;
  const wt = d.worktreePath;
  let error = '';
  const plan = await invoke<string>('read_task_file', { worktreePath: wt, name: DRAFT_FILE })
    .catch((err) => { error = errorText(err); return null; });
  if (plan?.trim()) {
    patchDraft(id, d.id, { phase: 'collected', plan });
    await dropWorktree(wt);
    return;
  }
  patchDraft(id, d.id, { phase: 'failed', error: `No ${DRAFT_FILE} to collect${error ? ` (${error})` : ''}; its worktree is kept at ${wt}.` });
  await Promise.all(terminalsInWorktree(wt).map((t) => forceStopSession(t).catch(() => {})));
}

async function waitForPlans(o: Orchestration, args: Record<string, unknown>): Promise<string> {
  if (!o.drafts?.length) throw new Error('This orchestration has no plan drafters: plan it yourself.');
  const secs = waitSecs(args.timeout_sec);
  const deadline = Date.now() + secs * 1000;
  for (;;) {
    const now = getOrchestration(o.id);
    if (!now?.drafts) throw new Error('This orchestration no longer exists in Agentrium.');
    const pending = draftsPending(now.drafts);
    const states = new Map(pending.map((d) => [d.id, draftState(d)]));
    const asking = pending.filter((d) => states.get(d.id) === 'needs-input');
    if (asking.length > 0) {
      return `Drafter ${asking.map((d) => d.id).join(', ')} needs input: the user has to answer it in its tab. Call wait_for_plans again.`;
    }
    if (pending.every((d) => d.phase === 'drafting' && isSettled(states.get(d.id) as ContenderState))) {
      for (const d of pending) await collectDraft(o.id, d);
      const done = getOrchestration(o.id)?.drafts ?? [];
      return `${plansText(done)}\n\n---\n\nPick the better plan or combine the best of both, then call submit_plan.`;
    }
    if (Date.now() >= deadline) {
      return `Still drafting after ${secs}s: ${pending.map((d) => `${d.id} ${states.get(d.id)}`).join(', ')}. Call wait_for_plans again.`;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function submitPlan(o: Orchestration, args: Record<string, unknown>): Promise<string> {
  const text = str(args.plan).trim();
  if (!text) throw new Error('Give the final plan in plan.');
  // Drafts still running are no longer needed.
  for (const d of draftsPending(o.drafts)) {
    patchDraft(o.id, d.id, { phase: 'failed', error: 'Stopped: the planner submitted a plan first.' });
    if (d.worktreePath) await dropWorktree(d.worktreePath);
  }
  store().patch(o.id, { finalPlan: { text, choice: str(args.choice).trim() || 'combined' } });
  return 'Plan recorded. Spawn the workers now: give each one the files it owns, and after for work that builds on another task.';
}

// --- Finish -------------------------------------------------------------------

/** End the run: stop the planner, merge the QA winner (null: none), commit
 *  every leftover, release the planner worktree so the branch can be checked
 *  out, and write the summary. Re-runnable after a failure. */
export async function finishOrchestration(id: string, qaWinnerWorktree: string | null): Promise<void> {
  return runFinish(claimFinish(id), qaWinnerWorktree);
}

/** Mark the run as finishing, synchronously, so a second finish (tool call
 *  or button) in the meantime is refused instead of running twice. */
function claimFinish(id: string): Orchestration {
  const o = getOrchestration(id);
  if (!o) throw new Error('This orchestration no longer exists in Agentrium.');
  const blocked = finishBlockReason(o);
  if (blocked) throw new Error(blocked);
  store().patch(id, { result: { phase: 'finishing', branch: o.integrationBranch, summary: null, error: null, finishedAt: null } });
  return o;
}

async function runFinish(o: Orchestration, qaWinnerWorktree: string | null): Promise<void> {
  const { id } = o;
  const branch = o.integrationBranch;
  try {
    const planner = plannerTerminalId(o);
    if (planner) await forceStopSession(planner);
    for (const d of draftsPending(o.drafts)) {
      patchDraft(id, d.id, { phase: 'failed', error: 'Stopped: the orchestration finished.' }); // a launching one drops itself
      if (d.worktreePath) await dropWorktree(d.worktreePath);
    }
    await commitLeftovers(o.integrationWorktree, 'Planner changes');

    let qaWinner: string | null = null;
    let qaKept: string[] = [];
    const race = o.qaRaceId ? await getRace(o.qaRaceId).catch(() => null) : null;
    if (race && (race.status === 'running' || race.status === 'judging')) {
      const winner = race.contenders.find((c) => qaWinnerWorktree && samePath(c.worktreePath, qaWinnerWorktree)) ?? null;
      for (const c of race.contenders) {
        const commit = commitLeftovers(c.worktreePath, `QA fixes (${c.model ?? c.label})`);
        if (c === winner) {
          // Its fixes are what we were asked to merge: a failed commit (a
          // rejecting hook, a missing worktree) stops the finish instead of
          // discarding them below.
          await commit.catch((err) => {
            throw new Error(`Could not commit the chosen QA session's changes in ${c.worktreePath}: ${errorText(err)}`);
          });
        } else {
          await commit.catch(() => {}); // a loser is discarded anyway
        }
        await stopSessionsIn(c.worktreePath);
      }
      const ahead = winner ? (await getTaskStatus(winner.worktreePath)).ahead : 0;
      // Losers of a chosen winner are dropped. With no winner the QA fixes
      // were never compared, so their branches (leftovers committed above)
      // are kept for the user; only the worktrees go.
      const discard = (c: RaceContender) => ({
        worktree_path: c.worktreePath, keep_branch: !winner, confirm_unmerged: true, confirm_uncommitted: true,
      });
      if (winner && ahead > 0) {
        await decideRace({
          race_id: race.id, winner_worktree: winner.worktreePath,
          winner_action: { kind: 'merge', mode: 'squash', message: `QA fixes (${winner.model ?? winner.label})` },
          losers: race.contenders.filter((c) => c !== winner).map(discard), stats: {},
        });
        qaWinner = winner.model ?? winner.label;
      } else {
        // No winner, or a winner with nothing to fix: nothing to merge.
        await abandonRace(race.id, race.contenders.map(discard), {});
        if (winner) qaWinner = `${winner.model ?? winner.label} (no changes needed)`;
        else qaKept = race.contenders.map((c) => c.branch).filter((b): b is string => !!b);
      }
      useRaceStore.getState().upsert(await getRace(race.id));
    }

    const status = await getTaskStatus(o.integrationWorktree);
    const done = getOrchestration(id) ?? o;
    let summary = finishSummary(done, { commitsAhead: status.ahead, changedFiles: status.changed_files, qaWinner, qaKept });
    // Keep the branch, drop the worktree: a branch checked out in a worktree
    // cannot be checked out anywhere else.
    await finishTask(o.integrationWorktree, { kind: 'keep' }).catch((err) => {
      summary += `\n\nNote: the planner worktree ${o.integrationWorktree} could not be removed (${errorText(err)}). Remove it to check the branch out in your main repo.`;
    });
    store().patch(id, { result: { phase: 'finished', branch, summary, error: null, finishedAt: new Date().toISOString() } });
  } catch (err) {
    store().patch(id, { result: { phase: 'failed', branch, summary: null, error: errorText(err), finishedAt: null } });
    throw err;
  }
}

async function finishTool(o: Orchestration, args: Record<string, unknown>): Promise<string> {
  const pick = str(args.qa_winner).trim().toLowerCase();
  if (!pick) throw new Error('Give qa_winner: qa1, qa2 or none.');
  const race = o.qaRaceId ? useRaceStore.getState().races[o.qaRaceId] : undefined;
  let winner: string | null = null;
  if (pick !== 'none') {
    const idx = Number(pick.replace(/^qa/, '')) - 1;
    winner = race?.contenders[idx]?.worktreePath ?? null;
    if (!winner) throw new Error(`Unknown QA session: ${pick}. Use qa1, qa2 or none.`);
  }
  if (str(args.summary).trim()) store().patch(o.id, { qaSummary: str(args.summary) });
  const claimed = claimFinish(o.id);
  // Finishing stops this planner session, so reply first and finish after.
  setTimeout(() => {
    runFinish(claimed, winner).catch((err) => toast.error('Could not finish the orchestration', errorText(err)));
  }, 1500);
  return `Finishing: ${winner ? `merging ${pick} into` : 'closing'} ${o.integrationBranch}, then this session is stopped. The user gets the branch and a summary.`;
}

async function dispatch(c: OrchestratorCall): Promise<string> {
  const o = getOrchestration(c.orchestration_id);
  if (!o) throw new Error('This orchestration no longer exists in Agentrium.');
  if (!o.integrationBranch) {
    throw new Error(o.result?.error ?? 'The orchestration is still being set up. Try again in a moment.');
  }
  switch (c.tool) {
    case 'spawn_worker': return spawnWorker(o, c.args);
    case 'list_workers': return report(o.id);
    case 'wait_for_workers': return waitForWorkers(o, c.args);
    case 'finish_worker': return finishWorker(o, c.args);
    case 'start_qa': return startQa(o, c.args);
    case 'wait_for_plans': return waitForPlans(o, c.args);
    case 'submit_plan': return submitPlan(o, c.args);
    case 'finish': return finishTool(o, c.args);
    default: throw new Error(`Unknown tool: ${c.tool}`);
  }
}

async function handleCall(c: OrchestratorCall): Promise<void> {
  let ok = true;
  let text: string;
  try {
    text = await dispatch(c);
  } catch (err) {
    ok = false;
    text = errorText(err);
  }
  // Best effort: a rejected or false reply means the call already timed out
  // on the backend, which answered the planner with its own error.
  invoke('orchestrator_reply', { callId: c.call_id, ok, text }).catch(() => {});
}

/** Answer planner tool calls and resume queued workers. Returns the unsubscribe. */
export function subscribeOrchestrator(): () => void {
  let disposed = false;
  let unlisten: (() => void) | null = null;
  listen<OrchestratorCall>('orchestrator-call', (e) => { void handleCall(e.payload); })
    .then((u) => { if (disposed) u(); else unlisten = u; })
    .catch((err) => reportInvokeFailure('listen_orchestrator_call', err));
  for (const id of Object.keys(store().orchestrations)) pump(id);
  return () => { disposed = true; unlisten?.(); };
}

/** Change the open-worker limit; a higher one starts queued workers at once. */
export function setMaxWorkers(id: string, n: number): void {
  store().patch(id, { maxWorkers: clampWorkers(n) });
  pump(id);
}

/** The planner's live terminal, if it is open. */
export function plannerTerminalId(o: Orchestration): string | null {
  for (const t of useTerminalStore.getState().terminals.values()) {
    if (t.config.task?.plannerOf === o.id) return t.config.id;
  }
  return null;
}

/** The orchestration's open sessions: planner, workers and plan drafters.
 *  QA races are listed in Race mode and stopped there. */
export function liveSessionIds(o: Orchestration): string[] {
  const planner = plannerTerminalId(o);
  // Only worktrees still in use: a merged or discarded worker's path is
  // deleted and can be reused by a later task with the same title, whose
  // sessions are not this orchestration's to stop.
  const inUse = [
    ...o.workers.filter((w) => w.phase === 'open'),
    ...draftsPending(o.drafts),
    // A failed draft keeps its worktree (no PLAN.md) and is stopped already.
  ];
  const worktrees = inUse.flatMap((x) => (x.worktreePath ? [x.worktreePath] : []));
  const others = worktrees.flatMap(terminalsInWorktree);
  return [...new Set(planner ? [planner, ...others] : others)];
}

/** Terminal ids that belong to a live orchestration (planner, open workers,
 *  drafters). They must stay in the main window: only it answers the
 *  planner and sees their state. */
export function orchestrationSessionIds(): Set<string> {
  const out = new Set<string>();
  for (const o of Object.values(store().orchestrations)) {
    if (o.result?.phase === 'finished') continue;
    for (const id of liveSessionIds(o)) out.add(id);
  }
  return out;
}

/** Kill a session's whole process tree, then close its tab. */
export async function forceStopSession(terminalId: string): Promise<void> {
  await invoke('force_stop_terminal', { id: terminalId });
  await useTerminalStore.getState().closeTerminal(terminalId);
}

/** Force stop every planner, worker and drafter session. Queued and starting
 *  workers and drafts are cancelled (a starting one drops the session it gets),
 *  so nothing runs afterwards; worktrees, branches and commits stay. */
export async function forceStopOrchestration(id: string): Promise<void> {
  const o = getOrchestration(id);
  if (!o) return;
  for (const w of o.workers) {
    if (w.phase === 'queued' || w.phase === 'launching') {
      store().patchWorker(id, w.id, { phase: 'discarded', error: 'Stopped before it started.' });
    }
  }
  for (const d of draftsPending(o.drafts)) patchDraft(id, d.id, { phase: 'failed', error: 'Force stopped.' });
  await Promise.all(liveSessionIds(o).map(forceStopSession));
}

/** Planner brief with the goal and live worker status, for a restart or to
 *  paste into any session when a restart is not possible. */
export async function plannerHandoff(id: string): Promise<string> {
  const o = getOrchestration(id);
  if (!o) throw new Error('This orchestration no longer exists in Agentrium.');
  return plannerRestartPrompt(o, await report(id));
}

/** Replace the planner with a new session in its worktree: after its session
 *  died (or was restored with no conversation left to continue), or to swap
 *  out a stuck one. The old session's process tree is force stopped; the new
 *  one gets the handoff and the agentrium tools, so the flow continues. */
export async function restartPlanner(id: string): Promise<void> {
  const o = getOrchestration(id);
  if (!o?.integrationWorktree) throw new Error('This orchestration has no planner worktree yet.');
  if (o.result && o.result.phase !== 'failed') throw new Error('This orchestration is finished: its planner is no longer needed.');
  const terminals = useTerminalStore.getState();
  const dead = plannerTerminalId(o);
  const keptArgs = dead ? terminals.terminals.get(dead)?.config.claude_args : undefined; // keeps its model
  if (dead) await forceStopSession(dead);
  const launch = resolveLaunchConfig('claude', null, useAppStore.getState().defaultAgentArgs,
    useAgentRegistryStore.getState().defaultBindingsFor('claude'));
  const task: TaskInfo = {
    title: o.title, branch: o.integrationBranch, baseBranch: o.baseBranch,
    worktreePath: o.integrationWorktree, repoPath: o.repoPath, plannerOf: id,
  };
  const prompt = await plannerHandoff(id);
  const tid = await terminals.createTerminal(
    o.title, o.integrationWorktree, keptArgs ?? launch.args, launch.envVars, undefined, o.title,
    undefined, undefined, false, undefined, 'claude', launch.bindings, task, { initialPrompt: prompt },
  );
  if (needsStaging(useTerminalStore.getState().terminals.get(tid)?.config.prompt_delivery)) {
    useAppStore.getState().setPromptDraft(tid, prompt);
  }
}

/** Drop a finished orchestration from the list. Sessions, worktrees and
 *  branches are left as they are (they are ordinary tasks). */
export function removeOrchestration(id: string): void {
  store().remove(id);
}

export interface LaunchOrchestrationParams {
  repoPath: string;
  title: string;
  goal: string;
  baseBranch?: string | null;
  plannerModel: string | null;
  plannerEffort?: string | null;
  workerAgent: AgentKind;
  workerModel: string | null;
  maxWorkers: number;
  qaModels: [string, string];
  /** Two drafters write independent plans first; empty: the planner plans alone. */
  drafters?: PlanDrafter[];
  /** Workers and drafters run with their CLI's auto-approval. */
  autoAccept?: boolean;
  setupRunId?: string;
  onPhase?: Parameters<typeof launchTask>[0]['onPhase'];
}

/** Create the planner: a Claude task (the integration worktree) launched with
 *  the orchestrator tools. Returns the orchestration id. */
export async function launchOrchestration(p: LaunchOrchestrationParams): Promise<string> {
  const id = crypto.randomUUID();
  const o: Orchestration = {
    id, title: p.title.trim(), goal: p.goal, repoPath: p.repoPath, baseBranch: p.baseBranch?.trim() ?? '',
    integrationBranch: '', integrationWorktree: '', workerAgent: p.workerAgent, workerModel: p.workerModel,
    maxWorkers: clampWorkers(p.maxWorkers), qaModels: p.qaModels, qaPhase: 'none', qaRaceId: null, qaError: null,
    workers: [], createdAt: new Date().toISOString(),
    autoAccept: !!p.autoAccept,
    drafts: (p.drafters ?? []).map((d, i) => ({
      ...d, id: String.fromCharCode(65 + i), phase: 'launching' as const,
      worktreePath: null, branch: null, plan: null, error: null,
    })),
  };
  // Stored first so a fast first tool call finds it; dispatch waits for the
  // integration branch below before acting.
  store().upsert(o);
  try {
    const terminalId = await launchTask({
      repoPath: p.repoPath,
      title: o.title,
      baseBranch: p.baseBranch,
      agent: 'claude',
      titleAsPrompt: false,
      promptText: plannerPrompt(o),
      deliverPromptAtSpawn: true,
      profile: modelProfile('claude', p.plannerModel, p.repoPath, p.plannerEffort),
      setupRunId: p.setupRunId,
      onPhase: p.onPhase,
      plannerOf: id,
    });
    const task = useTerminalStore.getState().terminals.get(terminalId)?.config.task;
    if (!task) throw new Error('The planner session started without its task.');
    store().patch(id, { integrationBranch: task.branch, integrationWorktree: task.worktreePath, baseBranch: task.baseBranch });
    // Drafters branch from the planner's branch, so they start after it.
    for (const d of o.drafts ?? []) void launchDraft(id, d.id);
    return id;
  } catch (err) {
    store().remove(id);
    throw err;
  }
}
