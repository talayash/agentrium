import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import type { Orchestration, OrchestrationWorker } from '../lib/orchestrator';
import { getWindowMode } from '../lib/windowMode';

/** Orchestrations by id. Local only, never synced: they point at worktrees on
 *  this machine. Workers are ordinary task worktrees (`tasks` table), so the
 *  usual cleanup still sees them if this store is lost. */
interface OrchestrationStore {
  orchestrations: Record<string, Orchestration>;
  upsert: (o: Orchestration) => void;
  patch: (id: string, patch: Partial<Orchestration>) => void;
  addWorker: (id: string, w: OrchestrationWorker) => void;
  patchWorker: (id: string, workerId: string, patch: Partial<OrchestrationWorker>) => void;
  remove: (id: string) => void;
  /** After a restart nothing is mid-launch any more. */
  markInterrupted: () => void;
}

const INTERRUPTED = 'Agentrium restarted while this was starting. If its worktree was already created, Clean up lists it.';
const PLANNER_INTERRUPTED = 'Agentrium restarted while the planner was starting, so this orchestration never got its branch. Remove it and start a new one.';
const STORE_KEY = 'agentrium-orchestrations';

/** Only the main window runs orchestrations (it answers the planner's tool
 *  calls and launches workers), so only it may write this store. A torn-off
 *  window reads it and follows the main window's writes (`storage` event);
 *  a write from there would overwrite newer state with a stale copy. */
const isMainWindow = () => getWindowMode().mode === 'main';
const readOnlyStorage = {
  getItem: (name: string) => localStorage.getItem(name),
  setItem: () => {},
  removeItem: () => {},
};

export const useOrchestrationStore = create<OrchestrationStore>()(
  persist(
    (set) => {
      const update = (id: string, fn: (o: Orchestration) => Orchestration) =>
        set((s) => (s.orchestrations[id] ? { orchestrations: { ...s.orchestrations, [id]: fn(s.orchestrations[id]) } } : {}));
      return {
        orchestrations: {},
        upsert: (o) => set((s) => ({ orchestrations: { ...s.orchestrations, [o.id]: o } })),
        patch: (id, patch) => update(id, (o) => ({ ...o, ...patch })),
        addWorker: (id, w) => update(id, (o) => ({ ...o, workers: [...o.workers, w] })),
        patchWorker: (id, workerId, patch) => update(id, (o) => ({
          ...o, workers: o.workers.map((w) => (w.id === workerId ? { ...w, ...patch } : w)),
        })),
        remove: (id) => set((s) => {
          const next = { ...s.orchestrations };
          delete next[id];
          return { orchestrations: next };
        }),
        markInterrupted: () => set((s) => {
          const next: Record<string, Orchestration> = {};
          for (const [id, o] of Object.entries(s.orchestrations)) {
            if (!o.integrationBranch && !o.result) {
              next[id] = { ...o, result: { phase: 'failed', branch: '', summary: null, error: PLANNER_INTERRUPTED, finishedAt: null } };
              continue;
            }
            next[id] = {
              ...o,
              workers: o.workers.map((w) => (w.phase === 'launching' ? { ...w, phase: 'failed', error: INTERRUPTED } : w)),
              ...(o.qaPhase === 'starting' ? { qaPhase: 'failed', qaError: INTERRUPTED } : {}),
              ...(o.drafts?.some((d) => d.phase === 'launching')
                ? { drafts: o.drafts.map((d) => (d.phase === 'launching' ? { ...d, phase: 'failed' as const, error: INTERRUPTED } : d)) }
                : {}),
              // A finish cut short can be run again; its steps are re-runnable.
              ...(o.result?.phase === 'finishing' ? { result: { ...o.result, phase: 'failed' as const, error: INTERRUPTED } } : {}),
            };
          }
          return { orchestrations: next };
        }),
      };
    },
    {
      name: STORE_KEY,
      version: 1,
      storage: createJSONStorage(() => (isMainWindow() ? localStorage : readOnlyStorage)),
      // Only at the main window's start: a torn-off window opening (or
      // following a write) must not fail the main window's live launches.
      onRehydrateStorage: () => (state) => { if (isMainWindow()) state?.markInterrupted(); },
    },
  ),
);

if (typeof window !== 'undefined' && !isMainWindow()) {
  window.addEventListener('storage', (e) => {
    if (e.key === STORE_KEY) void useOrchestrationStore.persist.rehydrate();
  });
}

export function getOrchestration(id: string): Orchestration | undefined {
  return useOrchestrationStore.getState().orchestrations[id];
}
