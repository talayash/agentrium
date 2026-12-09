import { create } from 'zustand';

interface ActivityStore {
  /** What each busy session is doing now ("Editing auth.rs"), by terminal id. */
  activities: Map<string, string>;
  put: (id: string, activity: string | null) => void;
  retain: (ids: Set<string>) => void;
}

// Written by the session-state poller every 500 ms: an unchanged value must
// not create a new Map, or every session card re-renders twice a second.
export const useActivityStore = create<ActivityStore>((set, get) => ({
  activities: new Map(),
  put: (id, activity) => {
    const old = get().activities.get(id) ?? null;
    if (old === activity) return;
    const activities = new Map(get().activities);
    if (activity) activities.set(id, activity);
    else activities.delete(id);
    set({ activities });
  },
  retain: (ids) => {
    const activities = get().activities;
    if ([...activities.keys()].every((id) => ids.has(id))) return;
    set({ activities: new Map([...activities].filter(([id]) => ids.has(id))) });
  },
}));
