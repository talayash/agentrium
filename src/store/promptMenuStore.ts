import { create } from 'zustand';
import { sameMenu, type PromptMenu } from '../lib/promptMenu';

interface PromptMenuStore {
  /** The selection menu each waiting session shows, by terminal id. */
  menus: Map<string, PromptMenu>;
  put: (id: string, menu: PromptMenu | null) => void;
  retain: (ids: Set<string>) => void;
}

// Written by the session-state poller every 500 ms, so a write that changes
// nothing must not create a new Map (that would re-render the sidebar).
export const usePromptMenuStore = create<PromptMenuStore>((set, get) => ({
  menus: new Map(),
  put: (id, menu) => {
    const old = get().menus.get(id);
    if (sameMenu(old, menu)) return;
    const menus = new Map(get().menus);
    if (menu) menus.set(id, menu);
    else menus.delete(id);
    set({ menus });
  },
  retain: (ids) => {
    const menus = get().menus;
    if ([...menus.keys()].every((id) => ids.has(id))) return;
    set({ menus: new Map([...menus].filter(([id]) => ids.has(id))) });
  },
}));
