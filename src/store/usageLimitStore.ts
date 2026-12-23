import { create } from 'zustand';
import type { ScheduledResume, SessionLimits } from '../lib/usageLimits';

/** Latest usage limits per terminal (filled by `useUsageLimits`) and the
 *  resumes the user asked for. In memory only: a scheduled resume needs
 *  Agentrium to stay open and does not survive a restart. */
interface UsageLimitState {
  byId: Record<string, SessionLimits>;
  resumes: Record<string, ScheduledResume>;
  replace: (next: Record<string, SessionLimits>) => void;
  schedule: (id: string, resume: ScheduledResume) => void;
  cancel: (id: string) => void;
}

export const useUsageLimitStore = create<UsageLimitState>((set, get) => ({
  byId: {},
  resumes: {},
  replace: (next) => {
    // Unchanged on most polls: skip the set and every subscriber's re-render.
    if (JSON.stringify(next) !== JSON.stringify(get().byId)) set({ byId: next });
  },
  schedule: (id, resume) => set((s) => ({ resumes: { ...s.resumes, [id]: resume } })),
  cancel: (id) => set((s) => {
    if (!(id in s.resumes)) return s;
    const { [id]: _dropped, ...resumes } = s.resumes;
    return { resumes };
  }),
}));
