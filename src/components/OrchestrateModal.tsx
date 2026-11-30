import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { FolderOpen, Workflow } from 'lucide-react';
import { allAgentSpecs, isCustomAgent, type AgentKind } from '../lib/agents';
import { CLAUDE_MODELS } from '../lib/claudeModels';
import { modelsForAgent } from '../lib/agentModels';
import { reportInvokeFailure } from '../lib/errorReporter';
import { DEFAULT_MAX_WORKERS, MAX_WORKERS, MIN_WORKERS, clampWorkers, type PlanDrafter } from '../lib/orchestrator';
import { launchOrchestration } from '../lib/orchestratorRuntime';
import { knownRepoPaths, repoPathForTerminal } from '../lib/tasks';
import { cancelTaskSetup, type LaunchPhase } from '../lib/taskSetup';
import { useAppStore } from '../store/appStore';
import { useTerminalStore } from '../store/terminalStore';
import { toast } from '../store/toastStore';
import { Modal } from './ui/Modal';

const FIELD = 'bg-elevation-0 text-text-primary text-[13px] px-2.5 py-1.5 rounded-md ring-1 ring-border-light focus:ring-accent-primary outline-none';
const INPUT = `w-full ${FIELD}`;

const claudeModels = () => CLAUDE_MODELS.filter((m) => m.alias !== 'default').map((m) => ({ value: m.alias, label: m.label }));

function modelOptions(kind: AgentKind): { value: string; label: string }[] {
  if (kind === 'claude') return claudeModels();
  return modelsForAgent(kind).map((m) => ({ value: m.alias, label: m.label }));
}

/** Effort levels each CLI accepts (claude --effort, codex model_reasoning_effort). */
function effortOptions(kind: AgentKind): string[] {
  if (kind === 'claude') return ['low', 'medium', 'high', 'xhigh', 'max'];
  if (kind === 'codex') return ['minimal', 'low', 'medium', 'high', 'xhigh'];
  return [];
}

function EffortSelect({ agent, value, onChange, label }: { agent: AgentKind; value: string; onChange: (v: string) => void; label: string }) {
  const levels = effortOptions(agent);
  if (levels.length === 0) return <span className="text-[11px] text-text-tertiary">no effort setting</span>;
  return (
    <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} className={FIELD}>
      <option value="">Default effort</option>
      {levels.map((l) => <option key={l} value={l}>{l}</option>)}
    </select>
  );
}

interface DrafterDraft { agent: AgentKind; model: string; effort: string }

/**
 * New Orchestration: a Claude planner in its own task worktree splits a goal
 * into tasks and hands them to worker sessions (Codex by default), at most
 * `maxWorkers` open at once, then starts a two-session Claude QA race.
 */
export function OrchestrateModal() {
  const close = useAppStore((s) => s.closeOrchestrateModal);
  const repoOptions = useMemo(() => knownRepoPaths(), []);
  const specs = allAgentSpecs();
  const [repoPath, setRepoPath] = useState(
    () => repoPathForTerminal(useTerminalStore.getState().activeTerminalId) ?? repoOptions[0] ?? '',
  );
  const [title, setTitle] = useState('');
  const [goal, setGoal] = useState('');
  const [baseBranch, setBaseBranch] = useState('');
  const [branches, setBranches] = useState<string[]>([]);
  const [currentBranch, setCurrentBranch] = useState<string | null>(null);
  const [plannerModel, setPlannerModel] = useState('opus');
  const [plannerEffort, setPlannerEffort] = useState('');
  const [drafting, setDrafting] = useState(false);
  const [drafters, setDrafters] = useState<DrafterDraft[]>(() => [
    { agent: 'claude', model: 'opus', effort: 'high' },
    specs.some((s) => s.kind === 'codex') ? { agent: 'codex', model: '', effort: 'high' } : { agent: 'claude', model: 'sonnet', effort: 'high' },
  ]);
  const patchDrafter = (i: number, p: Partial<DrafterDraft>) => setDrafters((ds) => ds.map((d, j) => (j === i ? { ...d, ...p } : d)));
  const [workerAgent, setWorkerAgent] = useState<AgentKind>(() => (specs.some((s) => s.kind === 'codex') ? 'codex' : 'claude'));
  const [workerModel, setWorkerModel] = useState('');
  const [maxWorkers, setMaxWorkers] = useState(DEFAULT_MAX_WORKERS);
  const [autoAccept, setAutoAccept] = useState(false);
  const [qaModels, setQaModels] = useState<[string, string]>(['opus', 'sonnet']);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [phase, setPhase] = useState<LaunchPhase | null>(null);
  const launching = useRef(false);
  const setupRunId = useRef('');

  useEffect(() => {
    let cancelled = false;
    setBranches([]);
    setCurrentBranch(null);
    setBaseBranch('');
    if (!repoPath) return;
    const handle = setTimeout(() => {
      invoke<{ current: string | null; branches: string[] }>('list_task_base_branches', { repoPath })
        .then((b) => { if (!cancelled) { setBranches(b.branches); setCurrentBranch(b.current); } })
        // Not a repo yet (mid-typing): start_task reports the real reason on submit.
        .catch(() => {});
    }, 250);
    return () => { cancelled = true; clearTimeout(handle); };
  }, [repoPath]);

  const browse = async () => {
    try {
      const selected = await open({ directory: true, multiple: false, defaultPath: repoPath || undefined });
      if (selected && typeof selected === 'string') setRepoPath(selected);
    } catch (err) {
      reportInvokeFailure('dialog_open_directory', err);
    }
  };

  const submit = async () => {
    if (launching.current) return;
    launching.current = true;
    setBusy(true);
    setError('');
    setupRunId.current = crypto.randomUUID();
    try {
      const id = await launchOrchestration({
        repoPath, title, goal, baseBranch: baseBranch || null, plannerModel: plannerModel || null, plannerEffort: plannerEffort || null,
        drafters: drafting
          ? drafters.map((d): PlanDrafter => ({ agent: d.agent, model: d.model.trim() || null, effort: d.effort || null }))
          : [],
        workerAgent, workerModel: workerModel || null, maxWorkers, qaModels, autoAccept,
        setupRunId: setupRunId.current, onPhase: setPhase,
      });
      close();
      useAppStore.getState().openOrchestrationsTab(id);
      toast.success('Orchestration started', `The planner is reading "${title.trim()}". Its workers appear here as it delegates.`);
    } catch (err) {
      // Validation and git refusals arrive as plain messages (user_err);
      // internal failures were reported by wrap_cmd / createTerminal.
      setError(String(err));
    } finally {
      launching.current = false;
      setBusy(false);
      setPhase(null);
    }
  };

  const workerModels = modelOptions(workerAgent);
  const canSubmit = !busy && repoPath.trim() !== '' && title.trim() !== '' && goal.trim() !== '';

  return (
    <Modal title="New Orchestration" showHeader onClose={() => { if (!busy) close(); }}
      // A typed-in goal must survive a stray click or Escape.
      closeOn="none" closeOnEscape={false}
      panelClassName="w-full max-w-2xl max-h-[90vh] overflow-y-auto">
      <form className="p-4 flex flex-col gap-3.5" onSubmit={(e) => { e.preventDefault(); if (canSubmit) void submit(); }}>
        <p className="text-[12px] text-text-secondary">
          A Claude planner splits the goal into tasks and hands each to a worker session in its own worktree. Finished work is
          merged into the planner&apos;s branch; then two Claude QA sessions review and fix it, and you pick the better one.
        </p>
        <label className="flex flex-col gap-1 text-[12px] text-text-secondary">
          Title
          <input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Add CSV export"
            className={INPUT} disabled={busy} />
        </label>
        <label className="flex flex-col gap-1 text-[12px] text-text-secondary">
          Goal (sent to the planner)
          <textarea value={goal} onChange={(e) => setGoal(e.target.value)} rows={7} disabled={busy}
            placeholder="Describe the outcome, constraints and how to verify it."
            className={`${INPUT} font-mono text-[12px] resize-y min-h-[120px]`} />
        </label>

        <div className="grid grid-cols-2 gap-3">
          <label className="flex flex-col gap-1 text-[12px] text-text-secondary">
            Repository
            <div className="flex gap-2">
              <input aria-label="Repository" list="orchestrate-repos" value={repoPath} onChange={(e) => setRepoPath(e.target.value)}
                placeholder="Path to a git repository" className={`${INPUT} font-mono text-[12px]`} disabled={busy} />
              <datalist id="orchestrate-repos">{repoOptions.map((r) => <option key={r} value={r} />)}</datalist>
              <button type="button" onClick={browse} disabled={busy} aria-label="Browse for repository"
                className="px-2 rounded-md ring-1 ring-border-light text-text-secondary hover:bg-fill-hover">
                <FolderOpen size={14} />
              </button>
            </div>
          </label>
          <label className="flex flex-col gap-1 text-[12px] text-text-secondary">
            Base branch
            <select value={baseBranch} onChange={(e) => setBaseBranch(e.target.value)} className={`${INPUT} font-mono text-[12px]`} disabled={busy}>
              <option value="">{currentBranch ? `Current branch (${currentBranch})` : 'Current branch'}</option>
              {branches.filter((b) => b !== currentBranch).map((b) => <option key={b} value={b}>{b}</option>)}
            </select>
          </label>
        </div>

        <fieldset disabled={busy} className="grid grid-cols-[7rem_1fr_1fr_8rem] items-center gap-2">
          <legend className="text-[12px] text-text-secondary mb-1">Sessions</legend>
          <span className="text-[12px] text-text-secondary">Planner</span>
          <span className={`${FIELD} opacity-70`}>Claude</span>
          <select aria-label="Planner model" value={plannerModel} onChange={(e) => setPlannerModel(e.target.value)} className={FIELD}>
            <option value="">Default model</option>
            {claudeModels().map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
          </select>
          <EffortSelect agent="claude" value={plannerEffort} onChange={setPlannerEffort} label="Planner effort" />

          <span className="text-[12px] text-text-secondary">Workers</span>
          <select aria-label="Worker agent" value={workerAgent} className={FIELD}
            onChange={(e) => { setWorkerAgent(e.target.value as AgentKind); setWorkerModel(''); }}>
            {specs.map((s) => <option key={s.kind} value={s.kind}>{s.displayName}</option>)}
          </select>
          {isCustomAgent(workerAgent) || workerModels.length === 0 ? (
            <input aria-label="Worker model" value={workerModel} placeholder="Model (optional)"
              onChange={(e) => setWorkerModel(e.target.value)} className={`${FIELD} font-mono text-[12px]`} />
          ) : (
            <select aria-label="Worker model" value={workerModel} onChange={(e) => setWorkerModel(e.target.value)} className={FIELD}>
              <option value="">Default model</option>
              {workerModels.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
            </select>
          )}
          <span />

          <span className="text-[12px] text-text-secondary">QA (Claude)</span>
          {([0, 1] as const).map((i) => (
            <select key={i} aria-label={`QA session ${i + 1} model`} value={qaModels[i]} className={FIELD}
              onChange={(e) => setQaModels((m) => (i === 0 ? [e.target.value, m[1]] : [m[0], e.target.value]))}>
              {claudeModels().map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
            </select>
          ))}
          <span />
        </fieldset>

        <fieldset disabled={busy} className="flex flex-col gap-2">
          <label className="flex items-start gap-2 text-[12px] text-text-secondary">
            <input type="checkbox" checked={drafting} onChange={(e) => setDrafting(e.target.checked)} className="mt-0.5" />
            <span>
              Draft two plans first
              <span className="block text-text-tertiary">Two sessions plan independently; the planner picks the better plan or combines the best of both before delegating.</span>
            </span>
          </label>
          {drafting && (
            <div className="grid grid-cols-[7rem_1fr_1fr_8rem] items-center gap-2">
              {drafters.map((d, i) => {
                const name = `Plan ${String.fromCharCode(65 + i)}`;
                return (
                  <Fragment key={i}>
                    <span className="text-[12px] text-text-secondary">{name}</span>
                    <select aria-label={`${name} agent`} value={d.agent} className={FIELD}
                      onChange={(e) => patchDrafter(i, { agent: e.target.value as AgentKind, model: '', effort: '' })}>
                      {specs.map((sp) => <option key={sp.kind} value={sp.kind}>{sp.displayName}</option>)}
                    </select>
                    <input aria-label={`${name} model`} value={d.model} placeholder="Default model (or type any)"
                      list={`drafter-models-${i}`} onChange={(e) => patchDrafter(i, { model: e.target.value })}
                      className={`${FIELD} font-mono text-[12px]`} />
                    <datalist id={`drafter-models-${i}`}>
                      {modelOptions(d.agent).map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
                    </datalist>
                    <EffortSelect agent={d.agent} value={d.effort} onChange={(v) => patchDrafter(i, { effort: v })} label={`${name} effort`} />
                  </Fragment>
                );
              })}
            </div>
          )}
        </fieldset>

        <label className="flex items-center gap-3 text-[12px] text-text-secondary">
          Max workers open at once
          <input type="number" aria-label="Max workers open at once" min={MIN_WORKERS} max={MAX_WORKERS} value={maxWorkers}
            onChange={(e) => setMaxWorkers(clampWorkers(Number(e.target.value)))} disabled={busy} className={`${FIELD} w-20 tabular-nums`} />
          <span className="text-text-tertiary">Extra tasks wait in a queue. The planner is one more session.</span>
        </label>

        <label className="flex items-start gap-2 text-[12px] text-text-secondary">
          <input type="checkbox" checked={autoAccept} onChange={(e) => setAutoAccept(e.target.checked)} disabled={busy} className="mt-0.5" />
          <span>
            Auto-accept for workers
            <span className="block text-text-tertiary">
              Workers and plan drafters run without approval prompts, using their CLI&apos;s own auto mode: Claude
              <span className="font-mono"> --permission-mode auto</span>, Codex <span className="font-mono">--approve-for-me</span> (automatic
              review inside the workspace sandbox). Custom agents still ask. Review their work before it is merged.
            </span>
          </span>
        </label>

        {error && <p role="alert" className="text-[12px] text-error whitespace-pre-wrap">{error}</p>}
        <div className="flex justify-end gap-2 pt-1">
          {phase === 'setup' ? (
            // Already finished is fine; the launch then fails or proceeds on its own.
            <button type="button" onClick={() => { cancelTaskSetup(setupRunId.current).catch(() => {}); }}
              className="px-3 py-1.5 text-[13px] text-text-secondary">Cancel</button>
          ) : (
            <button type="button" disabled={busy} onClick={close} className="px-3 py-1.5 text-[13px] text-text-secondary">Cancel</button>
          )}
          <button type="submit" disabled={!canSubmit}
            className="px-4 py-1.5 rounded-lg bg-accent-primary text-white text-[13px] font-medium disabled:opacity-50 flex items-center gap-1.5">
            <Workflow size={13} />
            {phase === 'setup' ? 'Running setup...' : busy ? 'Creating worktree...' : 'Start planner'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
