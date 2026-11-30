import { getWindowMode } from '../lib/windowMode';
import { useEffect, useMemo, useState } from 'react';
import {
  Activity, CheckCircle2, ChevronDown, ChevronRight, Copy, ExternalLink, FileDiff, Flag, GitBranch, GitCommitHorizontal,
  GitCompareArrows, GitMerge, Minus, Plus, RotateCcw, Square, Trash2, Workflow,
} from 'lucide-react';
import { CONTENDER_STATE_LABEL, type Race } from '../lib/races';
import {
  WORKER_STATE_LABEL, bucketOf, drafterLabel, finishBlockReason, isActive, latestActivity, progressCounts, sortForView,
  waitReason, workerBrief,
  MAX_WORKERS, MIN_WORKERS, slotsInUse,
  type Orchestration, type OrchestrationWorker, type ProgressBucket, type WorkerState,
} from '../lib/orchestrator';
import {
  draftState, finishOrchestration, forceStopOrchestration, forceStopSession, liveSessionIds, liveWorkerStates, plannerHandoff,
  plannerTerminalId,
  removeOrchestration, restartPlanner, setMaxWorkers,
} from '../lib/orchestratorRuntime';
import { terminalsInWorktree } from '../lib/worktreeTerminals';
import { reportInvokeFailure } from '../lib/errorReporter';
import { getTaskStatus, type TaskStatus } from '../lib/tasks';
import { focusTerminal } from '../lib/raceActions';
import { formatRelativeTime } from '../lib/relativeTime';
import { copyText } from '../lib/clipboard';
import { confirmAction } from '../lib/confirmDialog';
import { useRaceRows } from '../hooks/useRaceRows';
import { useAppStore } from '../store/appStore';
import { useAttentionStore } from '../store/attentionStore';
import { useInsightStore } from '../store/insightStore';
import { useOrchestrationStore } from '../store/orchestrationStore';
import { contenderStateFor, terminalForContender, useRaceStore } from '../store/raceStore';
import { useTerminalStore } from '../store/terminalStore';
import { toast } from '../store/toastStore';
import { BrandIcon } from './BrandIcon';
import { ContenderStateDot } from './RaceHeader';
import { Button } from './ui/Button';
import { EmptyState } from './ui/EmptyState';
import { IconTile } from './ui/IconTile';

// Status uses coloured dots and text only: --success/--warning/--error are
// plain vars, so Tailwind opacity fills (bg-warning/10) would not generate.
const DOT: Record<WorkerState, string> = {
  queued: 'bg-text-tertiary opacity-50', starting: 'bg-text-tertiary', working: 'bg-accent-primary animate-pulse',
  'needs-input': 'bg-warning', done: 'bg-success', exited: 'bg-text-secondary', error: 'bg-error', failed: 'bg-error',
  merged: 'bg-success', discarded: 'bg-text-tertiary opacity-40',
};

const TEXT: Record<WorkerState, string> = {
  queued: 'text-text-tertiary', starting: 'text-text-secondary', working: 'text-accent-primary',
  'needs-input': 'text-warning', done: 'text-success', exited: 'text-text-secondary', error: 'text-error',
  failed: 'text-error', merged: 'text-success', discarded: 'text-text-tertiary',
};

const BUCKETS: { key: ProgressBucket; label: string; bar: string }[] = [
  { key: 'merged', label: 'merged', bar: 'bg-success' },
  { key: 'review', label: 'ready for review', bar: 'bg-success opacity-50' },
  { key: 'attention', label: 'need attention', bar: 'bg-warning' },
  { key: 'working', label: 'working', bar: 'bg-accent-primary' },
  { key: 'queued', label: 'queued', bar: 'bg-text-tertiary opacity-40' },
];

const CARD = 'rounded-xl ring-1 ring-inset ring-seam bg-elevation-1';

function basename(p: string): string {
  const t = p.replace(/[\\/]+$/, '');
  return t.slice(Math.max(t.lastIndexOf('\\'), t.lastIndexOf('/')) + 1) || t;
}

function ago(iso: string, now: number): string {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? '' : formatRelativeTime(now - t);
}

/** Re-render every `ms` for relative times (cheaper than the 500 ms tick). */
function useTick(ms: number): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** Commits / files / uncommitted for open workers, refreshed every 5 s while
 *  the view is open. Keyed by worktree path. */
function useWorkerStats(workers: OrchestrationWorker[]): Record<string, TaskStatus> {
  const [stats, setStats] = useState<Record<string, TaskStatus>>({});
  const key = workers.filter((w) => w.phase === 'open' && w.worktreePath).map((w) => w.worktreePath).join('\n');
  useEffect(() => {
    if (!key) { setStats({}); return; }
    let cancelled = false;
    const paths = key.split('\n');
    const load = () => {
      void Promise.all(paths.map((p) => getTaskStatus(p).then((s) => [p, s] as const)
        // A worktree being removed mid-poll: its card just shows no stats.
        .catch(() => null)))
        .then((res) => {
          if (!cancelled) setStats(Object.fromEntries(res.filter((r): r is readonly [string, TaskStatus] => r !== null)));
        });
    };
    load();
    const t = setInterval(load, 5000);
    return () => { cancelled = true; clearInterval(t); };
  }, [key]);
  return stats;
}

function StateBadge({ state }: { state: WorkerState }) {
  return (
    <span className={`inline-flex items-center gap-1.5 px-2 h-5 rounded-full bg-fill-hover text-[11px] font-medium flex-shrink-0 ${TEXT[state]}`}>
      <span aria-hidden className={`w-1.5 h-1.5 rounded-full ${DOT[state]}`} />
      {WORKER_STATE_LABEL[state]}
    </span>
  );
}

function ProgressBar({ states, height = 'h-1.5' }: { states: WorkerState[]; height?: string }) {
  const counts = progressCounts(states);
  const total = BUCKETS.reduce((n, b) => n + counts[b.key], 0);
  return (
    <div className={`flex w-full ${height} rounded-full overflow-hidden bg-fill-hover`} role="img"
      aria-label={BUCKETS.filter((b) => counts[b.key] > 0).map((b) => `${counts[b.key]} ${b.label}`).join(', ') || 'No workers yet'}>
      {total > 0 && BUCKETS.map((b) => counts[b.key] > 0 && (
        <span key={b.key} className={`${b.bar} transition-[width] duration-300`} style={{ width: `${(counts[b.key] / total) * 100}%` }} />
      ))}
    </div>
  );
}

function OrchestrationListItem({ o, states, active, selected, now }: {
  o: Orchestration; states: WorkerState[]; active: boolean; selected: boolean; now: number;
}) {
  const select = useAppStore((s) => s.selectOrchestration);
  const merged = states.filter((s) => s === 'merged').length;
  const counted = states.filter((s) => bucketOf(s) !== null).length;
  const attention = states.filter((s) => bucketOf(s) === 'attention').length;
  return (
    <li>
      <button type="button" onClick={() => select(o.id)} aria-current={selected ? 'true' : undefined}
        className={`w-full text-left px-3 py-2.5 rounded-lg flex flex-col gap-1.5 transition-colors ${
          selected ? 'bg-fill-active ring-1 ring-inset ring-seam-strong' : 'hover:bg-fill-hover'}`}>
        <span className="flex items-center gap-2 min-w-0">
          <span aria-hidden className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${active ? 'bg-accent-primary animate-pulse' : 'bg-text-tertiary opacity-50'}`} />
          <span className="text-[12.5px] font-medium text-text-primary truncate">{o.title}</span>
          <span className="ml-auto text-[10.5px] text-text-tertiary flex-shrink-0">{ago(o.createdAt, now)}</span>
        </span>
        <span className="flex items-center gap-1.5 text-[11px] text-text-tertiary min-w-0">
          <span className="truncate">{basename(o.repoPath)}</span>
          <span aria-hidden>·</span>
          <span className="tabular-nums flex-shrink-0">{merged}/{counted} merged</span>
          {attention > 0 && <span className="text-warning flex-shrink-0">· {attention} need you</span>}
          {o.result ? <span className="flex-shrink-0">· {o.result.phase}</span> : o.qaPhase !== 'none' && <span className="flex-shrink-0">· QA {o.qaPhase}</span>}
        </span>
        <ProgressBar states={states} height="h-1" />
      </button>
    </li>
  );
}

function Brief({ o, w }: { o: Orchestration; w: OrchestrationWorker }) {
  const [open, setOpen] = useState(false);
  const sent = workerBrief(o, w);
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-1">
        <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open}
          className="flex items-center gap-1 text-[11px] font-medium text-text-secondary hover:text-text-primary">
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          Task sent to worker
        </button>
        <button type="button" aria-label={`Copy the task sent to ${w.id}`} title="Copy the full task text"
          onClick={() => { void copyText(sent).then((ok) => { if (ok) toast.success('Copied', `Task for ${w.id}`); }); }}
          className="ml-auto p-1 rounded text-text-tertiary hover:text-text-primary hover:bg-fill-hover">
          <Copy size={12} />
        </button>
      </div>
      <pre className={`whitespace-pre-wrap break-words font-mono text-[11.5px] leading-[1.5] text-text-secondary bg-elevation-0 rounded-lg px-2.5 py-2 ring-1 ring-inset ring-seam ${
        open ? 'max-h-[420px] overflow-y-auto' : 'line-clamp-3'}`}>
        {open ? sent : w.brief.trim()}
      </pre>
    </div>
  );
}

function WorkerCard({ o, w, state, stats, now }: {
  o: Orchestration; w: OrchestrationWorker; state: WorkerState; stats: TaskStatus | undefined; now: number;
}) {
  const terminals = useTerminalStore((s) => s.terminals);
  const terminal = w.worktreePath ? terminalForContender({ worktreePath: w.worktreePath }, terminals) : undefined;
  const records = useInsightStore((s) => (terminal ? s.byId.get(terminal.config.id)?.records : undefined));
  const activity = state === 'working' && records ? latestActivity(records) : null;
  const model = w.model ?? o.workerModel;
  const finished = w.phase === 'merged' || w.phase === 'discarded';
  return (
    <article className={`${CARD} p-3 flex flex-col gap-2.5 ${finished ? 'opacity-70' : ''}`} aria-label={`${w.id}: ${w.title}`}>
      <header className="flex items-start gap-2 min-w-0">
        <span className="px-1.5 h-5 rounded-md bg-fill-hover text-[10.5px] font-mono text-text-secondary flex items-center flex-shrink-0">{w.id}</span>
        <h4 className="text-[13px] font-medium text-text-primary leading-5 min-w-0 break-words">{w.title}</h4>
        <span className="ml-auto"><StateBadge state={state} /></span>
      </header>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-text-tertiary">
        <span className="flex items-center gap-1"><BrandIcon kind={o.workerAgent} size={11} />{model ?? 'default model'}</span>
        {w.branch && <span className="flex items-center gap-1 min-w-0"><GitBranch size={11} /><span className="font-mono truncate max-w-[220px]">{w.branch}</span></span>}
        <span>{ago(w.createdAt, now)}</span>
        {stats && (
          <>
            <span className="flex items-center gap-1 tabular-nums"><GitCommitHorizontal size={11} />{stats.ahead} commit{stats.ahead === 1 ? '' : 's'}</span>
            <span className="flex items-center gap-1 tabular-nums"><FileDiff size={11} />{stats.changed_files.length} file{stats.changed_files.length === 1 ? '' : 's'}</span>
            {stats.uncommitted.length > 0 && <span className="tabular-nums text-warning">{stats.uncommitted.length} uncommitted</span>}
          </>
        )}
      </div>

      {activity && (
        <p className="flex items-center gap-1.5 text-[11.5px] text-text-secondary min-w-0">
          <Activity size={12} className="text-accent-primary flex-shrink-0" />
          <span className="truncate font-mono">{activity}</span>
        </p>
      )}
      {!!w.files?.length && (
        <p className="text-[11px] text-text-tertiary min-w-0 truncate" title={w.files.join('\n')}>
          Owns <span className="font-mono">{w.files.join(', ')}</span>
          {!!w.after?.length && <> · after {w.after.join(', ')}</>}
        </p>
      )}
      {w.phase === 'queued' && (
        <p className="text-[11.5px] text-text-secondary">{waitReason(w, o.workers) ?? 'Waiting for a free slot.'}</p>
      )}
      {state === 'needs-input' && (
        <p className="text-[11.5px] text-warning">Waiting for an answer in its session. Open it to respond.</p>
      )}
      {w.error && <p className="text-[11.5px] text-error whitespace-pre-wrap break-words">{w.error}</p>}

      <Brief o={o} w={w} />

      {terminal && (
        <footer className="flex justify-end gap-1.5">
          <Button size="sm" variant="ghost" icon={<Square size={12} />} aria-label={`Force stop ${w.id}`}
            title="Kill this worker's session and every process it started. Its worktree and commits stay."
            onClick={async () => {
              const ok = await confirmAction(`Force stop ${w.id} "${w.title}"? Its worktree and commits stay; the planner can still merge or discard it.`, { okLabel: 'Force stop' });
              if (!ok || !w.worktreePath) return;
              await Promise.all(terminalsInWorktree(w.worktreePath).map(forceStopSession))
                .catch((err) => { toast.error('Could not stop the worker', String(err)); reportInvokeFailure('force_stop_terminal', err); });
            }}>
            Force stop
          </Button>
          <Button size="sm" variant="ghost" icon={<ExternalLink size={12} />} onClick={() => focusTerminal(terminal.config.id)}>
            Open session
          </Button>
        </footer>
      )}
    </article>
  );
}

function QaRace({ race }: { race: Race }) {
  const rows = useRaceRows(race);
  const openRaceTab = useAppStore((s) => s.openRaceTab);
  return (
    <div className="flex flex-col gap-2">
      <ul className="flex flex-col gap-1">
        {rows.map((r) => (
          <li key={r.contender.idx} className="flex items-center gap-2 text-[12px] text-text-secondary">
            <ContenderStateDot state={r.state} />
            <BrandIcon kind={r.contender.agent} size={12} />
            <span className="text-text-primary">{r.contender.label}</span>
            <span className="text-text-tertiary">{CONTENDER_STATE_LABEL[r.state]}</span>
            {r.diff && <span className="text-text-tertiary tabular-nums">· {r.diff.commits_ahead} commit(s), {r.diff.files.length} file(s)</span>}
            {r.terminal && (
              <button type="button" onClick={() => focusTerminal(r.terminal!.config.id)}
                className="ml-auto text-[11.5px] text-text-tertiary hover:text-text-primary flex items-center gap-1">
                <ExternalLink size={11} /> Open
              </button>
            )}
          </li>
        ))}
      </ul>
      <div>
        <Button size="sm" variant="ghost" icon={<GitCompareArrows size={12} />} onClick={() => openRaceTab(race.id, race.title)}>
          Compare their changes
        </Button>
      </div>
    </div>
  );
}

function PlanSection({ o }: { o: Orchestration }) {
  const [open, setOpen] = useState(false);
  const terminals = useTerminalStore((s) => s.terminals);
  if (!o.drafts?.length && !o.finalPlan) return null;
  return (
    <section className={`${CARD} p-3.5 flex flex-col gap-2`} aria-label="Plan">
      <h3 className="text-[12px] font-semibold text-text-primary flex items-center gap-2">
        Plan
        {!!o.drafts?.length && <span className="font-normal text-text-tertiary">independent drafts; the planner picks the better one or combines them</span>}
      </h3>
      {!!o.drafts?.length && (
        <ul className="flex flex-col gap-1">
          {o.drafts.map((d) => {
            const t = d.worktreePath ? terminalForContender({ worktreePath: d.worktreePath }, terminals) : undefined;
            return (
              <li key={d.id} className="flex items-center gap-2 text-[12px] text-text-secondary min-w-0">
                <span className="px-1.5 h-5 rounded-md bg-fill-hover text-[10.5px] font-mono flex items-center">{d.id}</span>
                <BrandIcon kind={d.agent} size={12} />
                <span className="text-text-primary truncate">{drafterLabel(d)}</span>
                {d.phase === 'collected'
                  ? <span className="text-[11px] text-success">Plan collected</span>
                  : <StateBadge state={draftState(d)} />}
                {d.error && <span className="text-[11px] text-error truncate" title={d.error}>{d.error}</span>}
                {t && (
                  <button type="button" onClick={() => focusTerminal(t.config.id)}
                    className="ml-auto text-[11.5px] text-text-tertiary hover:text-text-primary flex items-center gap-1">
                    <ExternalLink size={11} /> Open
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {o.finalPlan ? (
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-1">
            <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open}
              className="flex items-center gap-1 text-[11px] font-medium text-text-secondary hover:text-text-primary">
              {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              Final plan ({o.finalPlan.choice})
            </button>
            <button type="button" aria-label="Copy the final plan" title="Copy the final plan"
              onClick={() => { void copyText(o.finalPlan!.text).then((ok) => { if (ok) toast.success('Copied', 'Final plan'); }); }}
              className="ml-auto p-1 rounded text-text-tertiary hover:text-text-primary hover:bg-fill-hover">
              <Copy size={12} />
            </button>
          </div>
          <pre className={`whitespace-pre-wrap break-words font-mono text-[11.5px] leading-[1.5] text-text-secondary bg-elevation-0 rounded-lg px-2.5 py-2 ring-1 ring-inset ring-seam ${
            open ? 'max-h-[420px] overflow-y-auto' : 'line-clamp-4'}`}>
            {o.finalPlan.text}
          </pre>
        </div>
      ) : (
        <p className="text-[12px] text-text-tertiary">The planner records the final plan with submit_plan once it has compared the drafts.</p>
      )}
    </section>
  );
}

function FinishSection({ o }: { o: Orchestration }) {
  const [busy, setBusy] = useState(false);
  const race = useRaceStore((s) => (o.qaRaceId ? s.races[o.qaRaceId] : undefined));
  const r = o.result;
  if (r?.phase === 'finished') return <ResultCard o={o} />;
  const blocked = finishBlockReason(o);
  const qaLive = o.qaPhase === 'running' && race && (race.status === 'running' || race.status === 'judging') ? race : null;

  const finish = async (winner: string | null, label: string) => {
    const qaNote = qaLive && !winner ? ' No QA fixes are merged; the QA branches are kept so you can look at them.' : '';
    const ok = await confirmAction(
      `${label}? Every session of this orchestration is stopped, leftovers are committed and ${o.integrationBranch} is freed so you can check it out.${qaNote}`,
      { okLabel: 'Finish' },
    );
    if (!ok) return;
    setBusy(true);
    try {
      await finishOrchestration(o.id, winner);
      toast.success('Orchestration finished', `Check out ${o.integrationBranch} to use the result.`);
    } catch (err) {
      toast.error('Could not finish the orchestration', String(err));
      reportInvokeFailure('finish_orchestration', err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={`${CARD} p-3.5 flex flex-col gap-2`} aria-label="Finish">
      <h3 className="text-[12px] font-semibold text-text-primary">Finish</h3>
      <p className="text-[12px] text-text-tertiary">
        Merges the QA session you pick, commits any leftovers, stops every session and frees <span className="font-mono">{o.integrationBranch || 'the branch'}</span> so you
        can check it out, with a summary of what was done. The planner can also finish on its own after QA.
      </p>
      {r?.phase === 'finishing' && <p className="text-[12px] text-text-secondary">Finishing...</p>}
      {r?.phase === 'failed' && <p className="text-[12px] text-error whitespace-pre-wrap">{r.error} Fix it, then finish again.</p>}
      {blocked
        ? r?.phase !== 'finishing' && <p className="text-[12px] text-text-tertiary">{blocked}</p>
        : (
          <div className="flex flex-wrap gap-1.5">
            {qaLive?.contenders.map((c, i) => (
              <Button key={c.worktreePath} size="sm" variant="primary" icon={<GitMerge size={12} />} disabled={busy}
                onClick={() => { void finish(c.worktreePath, `Merge QA ${i + 1} (${c.model ?? c.label}) and finish`); }}>
                Merge QA {i + 1} ({c.model ?? c.label}) and finish
              </Button>
            ))}
            <Button size="sm" variant={qaLive ? 'ghost' : 'primary'} icon={<Flag size={12} />} disabled={busy}
              onClick={() => { void finish(null, qaLive ? 'Finish without merging QA' : 'Finish'); }}>
              {qaLive ? 'Finish without QA' : 'Finish'}
            </Button>
          </div>
        )}
    </section>
  );
}

function ResultCard({ o }: { o: Orchestration }) {
  const r = o.result!;
  const cmd = `git checkout ${r.branch}`;
  const copy = (text: string, what: string) => { void copyText(text).then((ok) => { if (ok) toast.success('Copied', what); }); };
  return (
    <section className={`${CARD} p-3.5 flex flex-col gap-2.5`} aria-label="Result">
      <h3 className="text-[12px] font-semibold text-text-primary flex items-center gap-2">
        <CheckCircle2 size={14} className="text-success" /> Finished
      </h3>
      <div className="flex flex-wrap items-center gap-1.5">
        <code className="font-mono text-[12px] text-text-primary bg-elevation-0 ring-1 ring-inset ring-seam rounded-md px-2 py-1">{cmd}</code>
        <Button size="sm" variant="ghost" icon={<Copy size={12} />} onClick={() => copy(cmd, 'Checkout command')}>Copy</Button>
        {r.summary && <Button size="sm" variant="ghost" icon={<Copy size={12} />} onClick={() => copy(r.summary!, 'Summary')}>Copy summary</Button>}
      </div>
      {r.summary && (
        <pre className="whitespace-pre-wrap break-words font-mono text-[11.5px] leading-[1.5] text-text-secondary bg-elevation-0 rounded-lg px-2.5 py-2 ring-1 ring-inset ring-seam max-h-[480px] overflow-y-auto">
          {r.summary}
        </pre>
      )}
    </section>
  );
}

function QaSection({ o }: { o: Orchestration }) {
  const race = useRaceStore((s) => (o.qaRaceId ? s.races[o.qaRaceId] : undefined));
  return (
    <section className={`${CARD} p-3.5 flex flex-col gap-2`} aria-label="QA">
      <h3 className="text-[12px] font-semibold text-text-primary flex items-center gap-2">
        QA <span className="font-normal text-text-tertiary">two Claude sessions ({o.qaModels.join(' and ')}) review and fix the merged result</span>
      </h3>
      {o.qaPhase === 'none' && (
        <p className="text-[12px] text-text-tertiary">Starts when the planner calls start_qa, after every worker is merged or discarded.</p>
      )}
      {o.qaPhase === 'starting' && <p className="text-[12px] text-text-secondary">Creating the QA worktrees and sessions...</p>}
      {o.qaPhase === 'failed' && <p className="text-[12px] text-error whitespace-pre-wrap">{o.qaError ?? 'QA could not start.'} The planner can call start_qa again.</p>}
      {o.qaPhase === 'running' && (race
        ? <QaRace race={race} />
        : <p className="text-[12px] text-text-tertiary">The QA race is no longer listed (decided or removed).</p>)}
    </section>
  );
}

function OrchestrationDetail({ o, states, now }: { o: Orchestration; states: Record<string, WorkerState>; now: number }) {
  const [goalOpen, setGoalOpen] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const terminals = useTerminalStore((s) => s.terminals);
  const terminalStates = useTerminalStore((s) => s.terminalStates);
  const items = useAttentionStore((s) => s.items);
  const seenBusy = useRaceStore((s) => s.seenBusy);
  const stats = useWorkerStats(o.workers);
  const plannerId = plannerTerminalId(o);
  const plannerRecords = useInsightStore((s) => (plannerId ? s.byId.get(plannerId)?.records : undefined));
  const plannerState = plannerId && o.integrationWorktree
    ? contenderStateFor({ worktreePath: o.integrationWorktree }, terminals, terminalStates, items, {}, seenBusy)
    : null;
  const plannerActivity = plannerState === 'working' && plannerRecords ? latestActivity(plannerRecords) : null;
  const rows = sortForView(o.workers.map((w) => ({ id: w.id, state: states[w.id], w })));
  const counts = progressCounts(rows.map((r) => r.state));
  const open = slotsInUse(o.workers);
  const queued = counts.queued;

  const live = liveSessionIds(o).length;
  const sessions = `${live} open session${live === 1 ? '' : 's'}`;

  const forceStop = async () => {
    const ok = await confirmAction(
      `Force stop "${o.title}"? Its ${sessions} and every process they started are killed, and queued workers are dropped. Worktrees, branches and commits stay.`,
      { okLabel: 'Force stop' },
    );
    if (!ok) return;
    await forceStopOrchestration(o.id).catch((err) => { toast.error('Could not stop every session', String(err)); reportInvokeFailure('force_stop_terminal', err); });
  };

  const remove = async () => {
    const ok = await confirmAction(
      live
        ? `Force stop its ${sessions} and remove "${o.title}" from the list? Worktrees, branches and commits are not touched.`
        : `Remove "${o.title}" from the list? Its worktrees and branches are not touched.`,
      { okLabel: live ? 'Stop and remove' : 'Remove' },
    );
    if (!ok) return;
    try {
      if (live) await forceStopOrchestration(o.id);
      removeOrchestration(o.id);
      useAppStore.getState().selectOrchestration(null);
    } catch (err) {
      toast.error('Could not stop every session', String(err));
      reportInvokeFailure('force_stop_terminal', err);
    }
  };

  // Error counts as dead: a restore with no conversation left exits with code 1.
  const plannerDead = !plannerState || plannerState === 'exited' || plannerState === 'error';
  // Not once finishing or finished: the planner's worktree is being removed.
  const canReplacePlanner = !!o.integrationWorktree && (!o.result || o.result.phase === 'failed');

  const replacePlanner = async () => {
    if (!plannerDead && !(await confirmAction(
      'Replace the running planner? Its session is force stopped and a new planner continues from the handoff.',
      { okLabel: 'Replace' },
    ))) return;
    setRestarting(true);
    try {
      await restartPlanner(o.id);
    } catch (err) {
      toast.error('Could not start a new planner', String(err));
      reportInvokeFailure('restart_planner', err);
    } finally {
      setRestarting(false);
    }
  };

  const copyHandoff = () => {
    plannerHandoff(o.id)
      .then((text) => copyText(text))
      .then((ok) => {
        if (ok) toast.success('Handoff copied', 'The goal, planner brief and every worker\'s status. Paste it into any session to continue.');
        else toast.error('Could not copy the handoff', 'The clipboard refused it. Click the window and try again.');
      })
      .catch((err) => { toast.error('Could not copy the handoff', String(err)); reportInvokeFailure('planner_handoff', err); });
  };

  return (
    <div className="max-w-5xl mx-auto px-6 py-5 flex flex-col gap-4">
      <header className="flex items-start gap-3">
        <IconTile icon={Workflow} tone="blue" size={32} />
        <div className="min-w-0 flex-1">
          <h2 className="text-[16px] font-semibold text-text-primary leading-tight break-words">{o.title}</h2>
          <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-text-tertiary">
            <span>{basename(o.repoPath)}</span>
            <span aria-hidden>·</span>
            <span className="font-mono">{o.baseBranch || 'base'}</span>
            <span aria-hidden>→</span>
            <span className="font-mono text-text-secondary">{o.integrationBranch || 'creating...'}</span>
            <span aria-hidden>·</span>
            <span>started {ago(o.createdAt, now)}</span>
            {o.autoAccept && (
              <>
                <span aria-hidden>·</span>
                <span title="Workers and drafters run with their CLI's auto-approval">workers auto-accept</span>
              </>
            )}
          </p>
        </div>
        <div className="flex items-center gap-1.5 flex-shrink-0">
          {plannerId && (
            <Button size="sm" variant="secondary" icon={<ExternalLink size={12} />} onClick={() => focusTerminal(plannerId)}>
              Open planner
            </Button>
          )}
          {live > 0 && (
            <Button size="sm" variant="ghost" icon={<Square size={12} />} onClick={() => { void forceStop(); }}
              title="Kill the planner and every worker session, including the processes they started">
              Force stop
            </Button>
          )}
          <Button size="sm" variant="ghost" icon={<Trash2 size={12} />} onClick={() => { void remove(); }} aria-label="Remove from list">
            Remove
          </Button>
        </div>
      </header>

      <section className={`${CARD} p-3.5`} aria-label="Goal">
        <button type="button" onClick={() => setGoalOpen((v) => !v)} aria-expanded={goalOpen}
          className="flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wide text-text-tertiary hover:text-text-secondary">
          {goalOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />} Goal
        </button>
        <p className={`mt-1.5 whitespace-pre-wrap text-[12.5px] leading-relaxed text-text-primary ${goalOpen ? '' : 'line-clamp-3'}`}>{o.goal}</p>
      </section>

      <section className={`${CARD} p-3.5 flex flex-col gap-2.5`} aria-label="Progress">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <h3 className="text-[12px] font-semibold text-text-primary">Progress</h3>
          <span className="flex flex-wrap gap-x-3 gap-y-1 text-[11.5px] text-text-secondary">
            {BUCKETS.map((b) => counts[b.key] > 0 && (
              <span key={b.key} className="flex items-center gap-1.5 tabular-nums">
                <span aria-hidden className={`w-2 h-2 rounded-sm ${b.bar}`} />{counts[b.key]} {b.label}
              </span>
            ))}
            {rows.length === 0 && <span className="text-text-tertiary">The planner has not spawned any workers yet.</span>}
          </span>
          <span className="ml-auto flex items-center gap-1.5 text-[11.5px] text-text-secondary">
            Open workers <span className="tabular-nums text-text-primary font-medium">{open}</span> of
            <button type="button" aria-label="Lower the open-worker limit" disabled={o.maxWorkers <= MIN_WORKERS}
              onClick={() => setMaxWorkers(o.id, o.maxWorkers - 1)}
              className="p-0.5 rounded ring-1 ring-inset ring-seam hover:bg-fill-hover disabled:opacity-40"><Minus size={11} /></button>
            <span className="tabular-nums text-text-primary font-medium w-3 text-center" aria-live="polite">{o.maxWorkers}</span>
            <button type="button" aria-label="Raise the open-worker limit" disabled={o.maxWorkers >= MAX_WORKERS}
              onClick={() => setMaxWorkers(o.id, o.maxWorkers + 1)}
              className="p-0.5 rounded ring-1 ring-inset ring-seam hover:bg-fill-hover disabled:opacity-40"><Plus size={11} /></button>
            {queued > 0 && <span className="text-text-tertiary">· {queued} queued</span>}
          </span>
        </div>
        <ProgressBar states={rows.map((r) => r.state)} height="h-2" />
      </section>

      <section className={`${CARD} p-3 flex items-center gap-3`} aria-label="Planner">
        <BrandIcon kind="claude" size={16} />
        <div className="min-w-0 flex-1">
          <p className="text-[12.5px] font-medium text-text-primary flex items-center gap-2">
            Planner
            {plannerState
              ? <span className="flex items-center gap-1.5 text-[11px] font-normal text-text-secondary"><ContenderStateDot state={plannerState} />{CONTENDER_STATE_LABEL[plannerState]}</span>
              : <span className="text-[11px] font-normal text-text-tertiary">session closed</span>}
          </p>
          {plannerActivity && <p className="text-[11.5px] text-text-tertiary font-mono truncate">{plannerActivity}</p>}
          {plannerDead && canReplacePlanner && (
            <p className="text-[11.5px] text-text-tertiary">
              The planner session ended. Restart it to continue: the new planner gets the goal, its brief and every worker&apos;s status.
            </p>
          )}
        </div>
        {canReplacePlanner && (
          <Button size="sm" variant={plannerDead ? 'primary' : 'ghost'} icon={<RotateCcw size={12} />} disabled={restarting}
            title={plannerDead
              ? 'Start a new planner in the same worktree with the handoff: goal, brief and every worker\'s status'
              : 'Force stop this planner and start a new one from the handoff, e.g. when it is stuck'}
            onClick={replacePlanner}>
            {restarting ? 'Starting planner...' : plannerDead ? 'Restart planner' : 'Replace planner'}
          </Button>
        )}
        <Button size="sm" variant="ghost" icon={<Copy size={12} />} onClick={copyHandoff}
          title="Copy the goal, planner brief and every worker's live status, to continue in any session">
          Copy handoff
        </Button>
      </section>

      <PlanSection o={o} />

      {rows.length > 0 && (
        <section aria-label="Workers" className="flex flex-col gap-2">
          <h3 className="text-[12px] font-semibold text-text-primary">Workers <span className="font-normal text-text-tertiary">({rows.length})</span></h3>
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
            {rows.map((r) => (
              <WorkerCard key={r.id} o={o} w={r.w} state={r.state} now={now}
                stats={r.w.worktreePath ? stats[r.w.worktreePath] : undefined} />
            ))}
          </div>
        </section>
      )}

      <QaSection o={o} />
      <FinishSection o={o} />
    </div>
  );
}

/** All orchestrations: pick one on the left, follow its planner, workers
 *  (with the exact task each was sent) and QA on the right. */
export function OrchestrationsView() {
  const orchestrations = useOrchestrationStore((s) => s.orchestrations);
  const selectedId = useAppStore((s) => s.selectedOrchestrationId);
  const openOrchestrateModal = useAppStore((s) => s.openOrchestrateModal);
  // Live state comes from these stores; subscribing re-renders on changes.
  const terminals = useTerminalStore((s) => s.terminals);
  useTerminalStore((s) => s.terminalStates);
  useAttentionStore((s) => s.items);
  useRaceStore((s) => s.seenBusy);
  const now = useTick(15_000);
  const detached = getWindowMode().mode !== 'main';

  const list = useMemo(
    () => Object.values(orchestrations).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [orchestrations],
  );
  if (detached) {
    return (
      <div className="h-full flex items-center justify-center bg-elevation-0">
        <EmptyState icon={<Workflow size={28} />} title="Orchestrations run in the main window"
          description="The main Agentrium window answers the planner and runs its workers. Open Orchestrations there." />
      </div>
    );
  }
  if (list.length === 0) {
    return (
      <div className="h-full flex items-center justify-center bg-elevation-0">
        <EmptyState icon={<Workflow size={28} />} title="No orchestrations yet"
          description="A Claude planner splits a goal into tasks for worker sessions, merges their work and starts QA. Everything it delegates shows up here."
          action={<Button variant="primary" icon={<Plus size={14} />} onClick={openOrchestrateModal}>New Orchestration</Button>} />
      </div>
    );
  }
  const current = (selectedId && orchestrations[selectedId]) || list[0];
  const statesFor = (o: Orchestration) => liveWorkerStates(o);
  const plannerOpen = (o: Orchestration) => [...terminals.values()].some((t) => t.config.task?.plannerOf === o.id);

  return (
    <div className="h-full flex min-h-0 bg-elevation-0">
      <aside className="w-72 flex-shrink-0 border-r border-seam flex flex-col min-h-0" aria-label="Orchestrations">
        <div className="flex items-center gap-2 px-3 h-11 border-b border-seam">
          <h2 className="text-[12.5px] font-semibold text-text-primary">Orchestrations</h2>
          <span className="text-[11px] text-text-tertiary tabular-nums">{list.length}</span>
          <Button size="sm" variant="ghost" icon={<Plus size={12} />} onClick={openOrchestrateModal} className="ml-auto">New</Button>
        </div>
        <ul className="flex-1 overflow-y-auto p-2 flex flex-col gap-1">
          {list.map((o) => (
            <OrchestrationListItem key={o.id} o={o} states={Object.values(statesFor(o))}
              active={isActive(o, plannerOpen(o))} selected={o.id === current.id} now={now} />
          ))}
        </ul>
      </aside>
      <main className="flex-1 min-w-0 overflow-y-auto">
        <OrchestrationDetail key={current.id} o={current} states={statesFor(current)} now={now} />
      </main>
    </div>
  );
}
