// Orchestrate mode, pure part: data shapes, the session-limit scheduler, the
// briefs each session starts with, and the reports the planner's tools return.
// The backend (`orchestrator.rs`) only relays tool calls; the limit and the
// queue live here, so the planner's prompt can never raise them.

import type { AgentKind } from './agents';
import type { InsightRecord } from './insightModel';
import type { ContenderState } from './races';

export const MIN_WORKERS = 1;
export const MAX_WORKERS = 8; // the grid's maximum
export const DEFAULT_MAX_WORKERS = 3;
export const WAIT_DEFAULT_SECS = 60;
export const WAIT_MAX_SECS = 120;

/** Lifecycle as the app records it. A worker in `open` has a live state on
 *  top (working, done, ...) derived from its terminal like a race contender. */
export type WorkerPhase = 'queued' | 'launching' | 'open' | 'merged' | 'discarded' | 'failed';

export interface OrchestrationWorker {
  id: string;
  title: string;
  brief: string;
  model: string | null;
  phase: WorkerPhase;
  worktreePath: string | null;
  branch: string | null;
  error: string | null;
  createdAt: string;
  /** Paths (folders or globs) it owns: no other open worker may share one. */
  files?: string[];
  /** Workers that must be merged before it starts (it branches after them). */
  after?: string[];
}

export type QaPhase = 'none' | 'starting' | 'running' | 'failed';

/** A drafting session's spec, as picked in the New Orchestration dialog. */
export interface PlanDrafter {
  agent: AgentKind;
  model: string | null;
  effort: string | null;
}

export type DraftPhase = 'launching' | 'drafting' | 'collected' | 'failed';

/** One independent plan draft (A, B) the planner compares before delegating. */
export interface PlanDraft extends PlanDrafter {
  id: string;
  phase: DraftPhase;
  worktreePath: string | null;
  branch: string | null;
  plan: string | null;
  error: string | null;
}

export type FinishPhase = 'finishing' | 'finished' | 'failed';

/** The end of the run: the branch to check out and what was done. */
export interface OrchestrationResult {
  phase: FinishPhase;
  branch: string;
  summary: string | null;
  error: string | null;
  finishedAt: string | null;
}

export interface Orchestration {
  id: string;
  title: string;
  goal: string;
  repoPath: string;
  /** The user's branch the orchestration started from. */
  baseBranch: string;
  /** The planner's task branch and worktree: finished work lands here. */
  integrationBranch: string;
  integrationWorktree: string;
  workerAgent: AgentKind;
  workerModel: string | null;
  maxWorkers: number;
  qaModels: [string, string];
  qaPhase: QaPhase;
  qaRaceId: string | null;
  qaError: string | null;
  workers: OrchestrationWorker[];
  createdAt: string;
  /** Plan drafts; absent or empty: the planner plans alone. */
  drafts?: PlanDraft[];
  /** The plan the planner chose or combined (submit_plan). */
  finalPlan?: { text: string; choice: string } | null;
  /** The planner's start_qa summary of what was built. */
  qaSummary?: string | null;
  /** Workers and drafters start with their CLI's auto-approval (autoAcceptArgs). */
  autoAccept?: boolean;
  result?: OrchestrationResult | null;
}

/** What the planner sees for a worker. */
export type WorkerState = 'queued' | 'starting' | ContenderState | 'merged' | 'discarded' | 'failed';

/** `timeout_sec` as the backend reads it (`wait_secs` in orchestrator.rs), so
 *  both sides agree on the deadline: a finite number or decimal string,
 *  rounded and clamped to 5..WAIT_MAX_SECS; anything else is the default. */
export function waitSecs(v: unknown): number {
  const n = typeof v === 'number' ? v
    : typeof v === 'string' && /^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?\s*$/.test(v) ? Number(v) : NaN;
  if (!Number.isFinite(n)) return WAIT_DEFAULT_SECS;
  return Math.min(WAIT_MAX_SECS, Math.max(5, Math.round(Math.max(0, n))));
}

export function clampWorkers(n: number): number {
  if (!Number.isFinite(n)) return DEFAULT_MAX_WORKERS;
  return Math.min(MAX_WORKERS, Math.max(MIN_WORKERS, Math.round(n)));
}

/** A worker holds a session slot from launch until it is finished. */
export function occupiesSlot(w: Pick<OrchestrationWorker, 'phase'>): boolean {
  return w.phase === 'launching' || w.phase === 'open';
}

export function slotsInUse(workers: OrchestrationWorker[]): number {
  return workers.filter(occupiesSlot).length;
}

/** Ownership key: forward slashes, no leading ./ or trailing /, lower case
 *  (conservative on case-sensitive disks), a glob cut to the folder holding
 *  its first wildcard. "" owns the whole repo. */
export function ownedPath(p: string): string {
  let s = p.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  const wild = s.search(/[*?[{]/);
  if (wild >= 0) s = s.slice(0, Math.max(0, s.lastIndexOf('/', wild)));
  return s.replace(/\/+$/, '').toLowerCase();
}

/** Equal, or one is a folder holding the other. */
function pathsOverlap(a: string, b: string): boolean {
  return !a || !b || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** Why a queued worker cannot start yet (an unmerged dependency, or files an
 *  open worker owns), or null. Workers that declare no files are not checked. */
export function waitReason(w: OrchestrationWorker, all: OrchestrationWorker[]): string | null {
  for (const dep of w.after ?? []) {
    const d = all.find((x) => x.id === dep);
    if (!d || d.phase === 'discarded' || d.phase === 'failed') {
      return `${dep} was ${d ? d.phase : 'removed'}, so it will never merge: discard this worker or respawn it`;
    }
    if (d.phase !== 'merged') return `waiting for ${dep} to merge`;
  }
  const mine = (w.files ?? []).map(ownedPath);
  if (mine.length === 0) return null;
  for (const o of all) {
    if (o.id === w.id || !occupiesSlot(o)) continue;
    const hit = (o.files ?? []).map(ownedPath).find((p) => mine.some((m) => pathsOverlap(m, p)));
    if (hit !== undefined) return `waiting for ${o.id}, which owns ${hit || 'the whole repo'}`;
  }
  return null;
}

/** A queued worker whose dependency was discarded, failed or removed: it can
 *  never start, so waiting on it must wake the planner instead of timing out. */
export function neverStarts(w: OrchestrationWorker | undefined, all: OrchestrationWorker[]): boolean {
  if (!w || w.phase !== 'queued') return false;
  return (w.after ?? []).some((dep) => {
    const d = all.find((x) => x.id === dep);
    return !d || d.phase === 'discarded' || d.phase === 'failed';
  });
}

/** A model name the planner may pick for a worker: letters, digits and
 *  . _ : / [ ] -, not starting with "-". It becomes a CLI argument value, so
 *  anything else (spaces, a leading dash) could smuggle in another flag. */
export function isModelName(m: string): boolean {
  return m.length <= 100 && /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]*$/.test(m);
}

/** Queued workers to launch now, oldest first, within the free slots, skipping
 *  any that wait on a dependency or on files a running worker owns. */
export function nextToStart(workers: OrchestrationWorker[], limit: number): string[] {
  let free = clampWorkers(limit) - slotsInUse(workers);
  const sim = workers.map((w) => ({ ...w }));
  const out: string[] = [];
  for (const w of sim) {
    if (free <= 0) break;
    if (w.phase !== 'queued' || waitReason(w, sim)) continue;
    w.phase = 'launching'; // later candidates see it as running
    out.push(w.id);
    free--;
  }
  return out;
}

export function workerState(w: OrchestrationWorker, live: ContenderState | undefined): WorkerState {
  switch (w.phase) {
    case 'queued': return 'queued';
    case 'launching': return 'starting';
    case 'open': return live ?? 'starting';
    default: return w.phase;
  }
}

/** States `wait_for_workers` returns on: the planner has something to do. */
export function needsPlanner(s: WorkerState): boolean {
  return s === 'done' || s === 'needs-input' || s === 'exited' || s === 'error' || s === 'failed';
}

/** Default wait targets: workers still on their way (queued, starting,
 *  working). Waiting on an already-done worker would return at once forever. */
export function defaultWaitTargets(states: Record<string, WorkerState>): string[] {
  return Object.entries(states)
    .filter(([, s]) => s === 'queued' || s === 'starting' || s === 'working')
    .map(([id]) => id);
}

export function nextWorkerId(workers: OrchestrationWorker[]): string {
  let n = workers.length + 1;
  while (workers.some((w) => w.id === `w${n}`)) n++;
  return `w${n}`;
}

/** Flags that let a worker or drafter run without approval prompts, using
 *  each CLI's own auto-approval (never the sandbox-off bypass flags): Claude's
 *  auto permission mode, Codex's automatic review inside the workspace-write
 *  sandbox. Custom agents have no known flag. Skipped when the session's args
 *  already choose a mode. */
export function autoAcceptArgs(agent: AgentKind, existing: string[] = []): string[] {
  const has = (flag: string) => existing.some((a) => a === flag || a.startsWith(`${flag}=`));
  if (agent === 'claude') {
    return has('--permission-mode') || has('--dangerously-skip-permissions') ? [] : ['--permission-mode', 'auto'];
  }
  if (agent === 'codex') {
    const chosen = ['--approve-for-me', '-a', '--ask-for-approval', '--dangerously-bypass-approvals-and-sandbox'].some(has);
    return chosen ? [] : ['--approve-for-me'];
  }
  return [];
}

/** Finishing or finished. A failed finish is open again: a replacement
 *  planner may spawn fix-up workers and rerun QA before finishing again. */
export function isClosed(o: Pick<Orchestration, 'result'>): boolean {
  return !!o.result && o.result.phase !== 'failed';
}

/** Why `spawn_worker` is refused, or null. */
export function spawnBlockReason(o: Orchestration, title: string, brief: string, after: string[] = []): string | null {
  if (isClosed(o)) return 'This orchestration is finished.';
  if (o.qaPhase !== 'none' && o.qaPhase !== 'failed') return 'QA has already started. Spawn no more workers.';
  if (!title.trim()) return 'Give the worker a title.';
  if (title.trim().length > 80) return 'Keep the title under 80 characters; put details in the brief.';
  if (!brief.trim()) return 'Give the worker a brief.';
  const unknown = after.filter((id) => !o.workers.some((w) => w.id === id));
  if (unknown.length > 0) return `Unknown worker in after: ${unknown.join(', ')}.`;
  const dead = after.filter((id) => o.workers.some((w) => w.id === id && (w.phase === 'discarded' || w.phase === 'failed')));
  if (dead.length > 0) return `${dead.join(', ')} will never merge (discarded or failed), so a worker after it would never start.`;
  return null;
}

/** Why `start_qa` is refused, or null. */
export function qaBlockReason(o: Orchestration): string | null {
  if (isClosed(o)) return 'This orchestration is finished.';
  if (o.qaPhase === 'starting' || o.qaPhase === 'running') return 'QA has already started.';
  const busy = o.workers.filter((w) => w.phase === 'queued' || occupiesSlot(w));
  if (busy.length > 0) {
    return `Finish every worker first (merge or discard): ${busy.map((w) => w.id).join(', ')} still open or queued.`;
  }
  if (!o.workers.some((w) => w.phase === 'merged')) return 'Nothing has been merged yet, so there is nothing to QA.';
  return null;
}

export function drafterLabel(d: PlanDrafter): string {
  return [d.agent, d.model, d.effort && `${d.effort} effort`].filter(Boolean).join(' ');
}

export function plannerPrompt(o: Pick<Orchestration, 'goal' | 'maxWorkers' | 'workerAgent' | 'drafts'>): string {
  const lines = [
    'Goal:',
    o.goal.trim(),
    '',
    `Use the agentrium tools to deliver it: plan, then spawn workers (${o.workerAgent}, up to ${o.maxWorkers} open at once), review and merge their work, and start QA when everything is merged.`,
  ];
  if (o.drafts?.length) {
    lines.push(
      '',
      `Planning: ${o.drafts.length} drafters are writing independent plans (${o.drafts.map((d) => `${d.id}: ${drafterLabel(d)}`).join('; ')}).`,
      'Explore the code yourself meanwhile, then call wait_for_plans. Compare the drafts critically: take the better one, or combine the best ideas of each.',
      'Record the result with submit_plan before spawning any worker.',
    );
  }
  lines.push('If the goal is unclear, ask me before spawning anything.');
  return lines.join('\n');
}

export const DRAFT_FILE = 'PLAN.md';

/** Brief for a drafting session: plan only, written to PLAN.md. */
export function drafterPrompt(o: Pick<Orchestration, 'goal'>, d: Pick<PlanDraft, 'id'>): string {
  return [
    `You are drafter ${d.id}: write an implementation plan. Another drafter plans the same goal independently, and a lead planner will pick the better plan or combine both. Do not implement anything.`,
    '',
    'Goal:',
    o.goal.trim(),
    '',
    `Explore the codebase, then write the plan to ${DRAFT_FILE} at the root of this worktree. It is the only file you may create or change. Include:`,
    '- the approach, and why it beats the alternatives you considered;',
    '- tasks for parallel workers: for each, a title, the files or folders it owns (no file in two tasks), what it must do and how to verify it;',
    '- which tasks depend on others, and shared contracts (types, interfaces, schemas) to commit before workers start, so parallel work does not collide;',
    '- risks and open questions.',
    `When ${DRAFT_FILE} is complete, end with a one-line summary.`,
  ].join('\n');
}

/** The drafts as `wait_for_plans` returns them. */
export function plansText(drafts: PlanDraft[]): string {
  return drafts.map((d) => [
    `## Plan ${d.id} (${drafterLabel(d)})`,
    d.plan?.trim() || `(no plan: ${d.error ?? `drafter ${d.phase}`})`,
  ].join('\n\n')).join('\n\n---\n\n');
}

/** Drafts still being written. */
export function draftsPending(drafts: PlanDraft[] | undefined): PlanDraft[] {
  return (drafts ?? []).filter((d) => d.phase === 'launching' || d.phase === 'drafting');
}

/** Brief for a planner reopened after its conversation was lost. */
export function plannerRestartPrompt(
  o: Pick<Orchestration, 'goal' | 'maxWorkers' | 'workerAgent' | 'integrationBranch' | 'drafts' | 'finalPlan'>,
  report: string,
): string {
  return [
    `You are taking over as planner. The previous planner session was lost; its work on ${o.integrationBranch} and the workers below are intact.`,
    '',
    plannerPrompt(o),
    '',
    'Current state (same as list_workers):',
    report,
    '',
    ...(o.finalPlan ? ['', `Final plan (submitted, ${o.finalPlan.choice}):`, o.finalPlan.text.trim(), ''] : []),
    'Check the integration branch history, then continue from where it stopped. Do not respawn work that is already open or merged.',
    'Without the agentrium tools in this session, work from the worktrees and branches above directly.',
  ].join('\n');
}

export function workerBrief(
  o: Pick<Orchestration, 'goal' | 'integrationBranch'>,
  w: Pick<OrchestrationWorker, 'brief' | 'files'>,
  others: Pick<OrchestrationWorker, 'id' | 'title' | 'files'>[] = [],
): string {
  const lines = [
    w.brief.trim(),
    '',
    '---',
    `You are one worker in a team delivering: ${firstLine(o.goal)}`,
    `Work only in this worktree. Your branch starts from the current ${o.integrationBranch}, where a reviewer merges finished work.`,
  ];
  if (w.files?.length) lines.push(`Files you own: ${w.files.join(', ')}. Keep your changes inside them.`);
  const busy = others.filter((x) => x.files?.length);
  if (busy.length > 0) {
    lines.push('Other workers are changing these right now. Do not edit them:');
    for (const x of busy) lines.push(`- ${x.id} (${x.title}): ${(x.files ?? []).join(', ')}`);
  }
  lines.push(
    'If your task needs a change in a file you do not own, do not make it: list it under "Needs from others" in your final summary.',
    'When the task is complete: run the relevant tests, commit your work with a descriptive message, and end with a short summary of what you changed and anything left undone.',
    'Do not push, merge or rebase.',
  );
  return lines.join('\n');
}

export interface ProjectSkill {
  name: string;
  description: string;
}

/** General QA checklist, used as-is when the project has no skills. */
const QA_CHECKLIST = [
  'Build the project and run the type checker and linter it uses.',
  'Run the test suite; add tests for behaviour the change introduced without coverage.',
  'Review the diff for bugs, unhandled errors, security problems and regressions in existing behaviour.',
  'Exercise the new behaviour the way a user would, where that is possible here.',
];

export function qaPrompt(
  o: Pick<Orchestration, 'goal' | 'integrationBranch' | 'baseBranch'>,
  summary: string,
  skills: ProjectSkill[],
): string {
  const lines = [
    'You are QA for work that several agents built and a planner merged.',
    '',
    '## Goal',
    o.goal.trim(),
    '',
    '## What was built (planner summary)',
    summary.trim() || '(none given)',
    '',
    '## Scope',
    `Review everything on this branch since ${o.baseBranch}: run \`git log --oneline ${o.baseBranch}..HEAD\` and \`git diff ${o.baseBranch}...HEAD\`.`,
    '',
  ];
  if (skills.length > 0) {
    lines.push('## Project skills', 'This project has skills. Use the ones that fit QA (verification, testing, review, security, running the app):');
    for (const s of skills) lines.push(`- ${s.name}${s.description ? `: ${s.description}` : ''}`);
    lines.push('', 'Also cover the checklist below where those skills do not.', '');
  }
  lines.push('## Checklist');
  QA_CHECKLIST.forEach((c, i) => lines.push(`${i + 1}. ${c}`));
  lines.push(
    '',
    '## Rules',
    '- Fix the problems you find, with small focused commits. Do not refactor or add features.',
    '- Do not push, merge or rebase. Another QA session is working independently; the user compares both.',
    '- End with a report: what you checked, what you fixed (with commits), and what still needs a human.',
  );
  return lines.join('\n');
}

export interface WorkerRow {
  id: string;
  title: string;
  state: WorkerState;
  branch?: string;
  worktree?: string;
  commits_ahead?: number;
  uncommitted?: number;
  changed_files?: string[];
  error?: string;
  files?: string[];
  after?: string[];
  /** Why a queued worker has not started. */
  waiting?: string;
}

/** A QA session as the planner sees it (`finish` takes its id). */
export interface QaRow {
  id: string;
  model: string;
  worktree: string;
  state: ContenderState;
}

/** The JSON report `list_workers` and `wait_for_workers` return. */
export function workerReport(o: Orchestration, rows: WorkerRow[], note?: string, qa?: QaRow[]): string {
  const report: Record<string, unknown> = {
    integration_branch: o.integrationBranch,
    limit: o.maxWorkers,
    open: slotsInUse(o.workers),
    queued: o.workers.filter((w) => w.phase === 'queued').length,
    workers: rows,
    qa: o.qaPhase === 'none' ? undefined : { phase: o.qaPhase, error: o.qaError ?? undefined, sessions: qa },
    result: o.result ? { phase: o.result.phase, branch: o.result.branch, error: o.result.error ?? undefined } : undefined,
    plans: o.drafts?.length
      ? { drafts: o.drafts.map((d) => ({ id: d.id, phase: d.phase })), final_plan_submitted: !!o.finalPlan }
      : undefined,
  };
  if (note) report.note = note;
  return JSON.stringify(report, null, 2);
}

// --- Orchestrations view -----------------------------------------------------

export const WORKER_STATE_LABEL: Record<WorkerState, string> = {
  queued: 'Queued', starting: 'Starting', working: 'Working', 'needs-input': 'Needs input', done: 'Ready for review',
  exited: 'Exited', error: 'Error', merged: 'Merged', discarded: 'Discarded', failed: 'Failed to start',
};

/** Display order: what needs someone first, finished work last. */
const VIEW_ORDER: Record<WorkerState, number> = {
  'needs-input': 0, error: 1, failed: 2, done: 3, exited: 4, working: 5, starting: 6, queued: 7, merged: 8, discarded: 9,
};

export function sortForView<T extends { id: string; state: WorkerState }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => VIEW_ORDER[a.state] - VIEW_ORDER[b.state]);
}

export type ProgressBucket = 'merged' | 'review' | 'attention' | 'working' | 'queued';

export function bucketOf(s: WorkerState): ProgressBucket | null {
  switch (s) {
    case 'merged': return 'merged';
    case 'done': case 'exited': return 'review';
    case 'needs-input': case 'error': case 'failed': return 'attention';
    case 'working': case 'starting': return 'working';
    case 'queued': return 'queued';
    default: return null; // discarded work is not progress
  }
}

export function progressCounts(states: WorkerState[]): Record<ProgressBucket, number> {
  const out: Record<ProgressBucket, number> = { merged: 0, review: 0, attention: 0, working: 0, queued: 0 };
  for (const s of states) {
    const b = bucketOf(s);
    if (b) out[b]++;
  }
  return out;
}

/** Still in flight: the planner is open, or work is queued, open or in QA. */
export function isActive(o: Orchestration, plannerOpen: boolean): boolean {
  if (o.result?.phase === 'finished') return false;
  return plannerOpen || o.qaPhase === 'starting' || o.qaPhase === 'running' || o.result?.phase === 'finishing'
    || draftsPending(o.drafts).length > 0 || o.workers.some((w) => w.phase === 'queued' || occupiesSlot(w));
}

/** Why the run cannot be finished yet, or null. */
export function finishBlockReason(o: Orchestration): string | null {
  if (o.result?.phase === 'finished') return 'Already finished.';
  if (o.result?.phase === 'finishing') return 'Already finishing.';
  if (!o.integrationWorktree) return 'The planner worktree does not exist yet.';
  if (o.qaPhase === 'starting') return 'QA is still starting.';
  const busy = o.workers.filter((w) => w.phase === 'queued' || occupiesSlot(w));
  if (busy.length > 0) return `Merge or discard every worker first: ${busy.map((w) => w.id).join(', ')}.`;
  return null;
}

/** Markdown summary written when the run finishes. */
export function finishSummary(
  o: Orchestration,
  f: { commitsAhead: number; changedFiles: string[]; qaWinner: string | null; qaKept?: string[] },
): string {
  const tick = '`';
  const lines = [
    `# ${o.title}`,
    '',
    `Branch ${tick}${o.integrationBranch}${tick} (${f.commitsAhead} commit${f.commitsAhead === 1 ? '' : 's'} on top of ${tick}${o.baseBranch}${tick}). Check it out with ${tick}git checkout ${o.integrationBranch}${tick}.`,
    '',
    '## Goal',
    o.goal.trim(),
    '',
    '## What was built',
    o.qaSummary?.trim() || '(The planner gave no summary.)',
  ];
  if (o.finalPlan) lines.push('', '## Plan', `Chosen: ${o.finalPlan.choice}.`);
  lines.push('', '## Workers');
  if (o.workers.length === 0) lines.push('(none)');
  for (const w of o.workers) lines.push(`- ${w.id} ${w.title}: ${w.phase}${w.error ? ` (${w.error})` : ''}`);
  lines.push('', '## QA', f.qaWinner ? `Winner merged: ${f.qaWinner}.` : 'No QA result was merged.');
  if (f.qaKept?.length) {
    lines.push(`The QA branches were kept so their fixes are not lost: ${f.qaKept.map((b) => `${tick}${b}${tick}`).join(', ')}.`);
  }
  lines.push('', `## Files changed (${f.changedFiles.length})`);
  for (const p of f.changedFiles.slice(0, 200)) lines.push(`- ${p}`);
  if (f.changedFiles.length > 200) lines.push(`- ... and ${f.changedFiles.length - 200} more`);
  return lines.join('\n');
}

/** One line for "what is it doing now", from the session's transcript
 *  records (present only while its transcript is tailed). */
export function latestActivity(records: InsightRecord[]): string | null {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r.kind === 'tool_use') return `${r.name}${r.target ? ` ${r.target}` : ''}`;
    if (r.kind === 'assistant_text' && r.text.trim()) return firstLine(r.text);
    if (r.kind === 'user_prompt') return null; // a new turn with nothing yet
  }
  return null;
}

function firstLine(text: string): string {
  const line = text.trim().split('\n')[0] ?? '';
  return line.length > 160 ? `${line.slice(0, 157)}...` : line;
}
