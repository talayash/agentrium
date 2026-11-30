import { Workflow, LayoutList } from 'lucide-react';
import { WORKER_STATE_LABEL, isActive, type Orchestration, type WorkerState } from '../lib/orchestrator';
import { liveWorkerStates } from '../lib/orchestratorRuntime';
import { focusTerminal } from '../lib/raceActions';
import { useAppStore } from '../store/appStore';
import { useAttentionStore } from '../store/attentionStore';
import { useOrchestrationStore } from '../store/orchestrationStore';
import { contenderStateFor, terminalForContender, useRaceStore } from '../store/raceStore';
import { useTerminalStore, type TerminalInstance } from '../store/terminalStore';
import { BrandIcon } from './BrandIcon';

const DOT: Partial<Record<WorkerState, string>> = {
  working: 'bg-accent-primary animate-pulse', 'needs-input': 'bg-warning', done: 'bg-success',
  error: 'bg-error', failed: 'bg-error', exited: 'bg-text-secondary',
};

function Row({ label, sub, state, onClick, agent }: {
  label: string; sub?: string; state: WorkerState; onClick?: () => void; agent: Orchestration['workerAgent'];
}) {
  return (
    <li>
      <button type="button" onClick={onClick} disabled={!onClick} title={`${label}: ${WORKER_STATE_LABEL[state]}`}
        className="w-full flex items-center gap-1.5 px-2.5 h-6 text-left text-[11.5px] text-text-secondary enabled:hover:bg-fill-hover enabled:hover:text-text-primary">
        <span aria-hidden className={`w-2 h-2 rounded-full flex-shrink-0 ${DOT[state] ?? 'bg-text-tertiary opacity-50'}`} />
        <BrandIcon kind={agent} size={11} />
        {sub && <span className="font-mono text-[10.5px] text-text-tertiary flex-shrink-0">{sub}</span>}
        <span className="truncate">{label}</span>
      </button>
    </li>
  );
}

function OrchestrationGroup({ o, planner }: { o: Orchestration; planner: TerminalInstance | undefined }) {
  const openTab = useAppStore((s) => s.openOrchestrationsTab);
  const terminals = useTerminalStore((s) => s.terminals);
  const terminalStates = useTerminalStore((s) => s.terminalStates);
  const items = useAttentionStore((s) => s.items);
  const seenBusy = useRaceStore((s) => s.seenBusy);
  const states = liveWorkerStates(o);
  const plannerState: WorkerState = planner && o.integrationWorktree
    ? contenderStateFor({ worktreePath: o.integrationWorktree }, terminals, terminalStates, items, {}, seenBusy)
    : 'exited';
  const inFlight = o.workers.filter((w) => w.phase !== 'merged' && w.phase !== 'discarded');
  const merged = o.workers.filter((w) => w.phase === 'merged').length;
  return (
    <div className="mx-2 mb-2 rounded-xl ring-1 ring-inset ring-seam bg-elevation-1" data-orchestration-group={o.id}>
      <button type="button" onClick={() => openTab(o.id)} aria-label={`Open orchestration ${o.title}`}
        title="Open the Orchestrations view: every worker, its task and progress"
        className="group w-full flex items-center gap-1.5 pl-2.5 pr-2 pt-2 pb-1 text-left rounded-t-xl hover:bg-fill-hover">
        <Workflow size={12} className="text-accent-primary flex-shrink-0" />
        <span className="text-[12px] font-medium text-text-primary truncate group-hover:underline">{o.title}</span>
        <span className="ml-auto text-[10.5px] text-text-tertiary tabular-nums flex-shrink-0">{merged}/{o.workers.length}</span>
        <LayoutList size={12} className="text-text-tertiary group-hover:text-text-primary flex-shrink-0" aria-hidden />
      </button>
      <ul className="pb-1.5">
        <Row label="Planner" agent="claude" state={plannerState}
          onClick={planner ? () => focusTerminal(planner.config.id) : undefined} />
        {inFlight.map((w) => {
          const t = w.worktreePath ? terminalForContender({ worktreePath: w.worktreePath }, terminals) : undefined;
          return (
            <Row key={w.id} sub={w.id} label={w.title} agent={o.workerAgent} state={states[w.id]}
              onClick={t ? () => focusTerminal(t.config.id) : () => openTab(o.id)} />
          );
        })}
      </ul>
    </div>
  );
}

/** One group per active orchestration at the top of the Sessions navigator. */
export function OrchestrationSidebarGroups() {
  const orchestrations = useOrchestrationStore((s) => s.orchestrations);
  const terminals = useTerminalStore((s) => s.terminals);
  const plannerOf =(o: Orchestration) => [...terminals.values()].find((t) => t.config.task?.plannerOf === o.id);
  const active = Object.values(orchestrations)
    .filter((o) => isActive(o, !!plannerOf(o)))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  if (active.length === 0) return null;
  return (
    <div className="pt-1" aria-label="Orchestrations">
      {active.map((o) => <OrchestrationGroup key={o.id} o={o} planner={plannerOf(o)} />)}
    </div>
  );
}
