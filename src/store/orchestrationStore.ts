import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { Orchestration, OrchestrationWorker } from '../lib/orchestrator';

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

const INTERRUPTED = 'Agentrium restarted while this was starting.';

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
      name: 'agentrium-orchestrations',
      version: 1,
      onRehydrateStorage: () => (state) => state?.markInterrupted(),
    },
  ),
);

export function getOrchestration(id: string): Orchestration | undefined {
  return useOrchestrationStore.getState().orchestrations[id];
}
