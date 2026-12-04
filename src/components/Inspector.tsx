import { X, GitCompareArrows, LayoutTemplate, Lightbulb, GraduationCap } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useAppStore } from '../store/appStore';
import { useLearnStore } from '../store/learnStore';
import { useTerminalStore } from '../store/terminalStore';
import { FileChangesPanel } from './FileChangesPanel';
import { WorkspacesPanel } from './WorkspacesPanel';
import { HintsPanel } from './HintsPanel';
import { LearnPanel } from './learn/LearnPanel';
import { Tooltip } from './ui/Tooltip';

type InspectorTab = 'changes' | 'workspaces' | 'commands' | 'learn';

// One tone per tab so the active one is recognisable by colour alone.
const TABS: { id: InspectorTab; label: string; Icon: LucideIcon; tone: 'git' | 'file' | 'idea' | 'web' }[] = [
  { id: 'changes', label: 'Changes', Icon: GitCompareArrows, tone: 'git' },
  { id: 'workspaces', label: 'Workspaces', Icon: LayoutTemplate, tone: 'file' },
  { id: 'commands', label: 'Commands', Icon: Lightbulb, tone: 'idea' },
  { id: 'learn', label: 'Learn', Icon: GraduationCap, tone: 'web' },
];

/**
 * One contextual inspector on the right, replacing the four separately-toggled
 * panels. A segmented switcher moves between Changes (Git), Workspaces
 * (saved terminal layouts), Commands (hints), and Learn (lesson cards, only
 * when the feature is enabled); the underlying panels keep
 * all their own logic. Visibility is driven by the (now mutually-exclusive)
 * store booleans, so keyboard shortcuts / command palette work unchanged.
 */
export function Inspector() {
  const changesOpen = useAppStore((s) => s.changesOpen);
  const workspacesOpen = useAppStore((s) => s.workspacesOpen);
  const hintsOpen = useAppStore((s) => s.hintsOpen);
  const toggleChanges = useAppStore((s) => s.toggleChanges);
  const toggleWorkspaces = useAppStore((s) => s.toggleWorkspaces);
  const toggleHints = useAppStore((s) => s.toggleHints);
  const learnEnabled = useAppStore((s) => s.learnEnabled);
  const learnOpen = useAppStore((s) => s.learnOpen);
  const toggleLearn = useAppStore((s) => s.toggleLearn);
  const activeTerminalId = useTerminalStore((s) => s.activeTerminalId);
  const unseen = useLearnStore((s) => (activeTerminalId ? s.byTerminal[activeTerminalId]?.unseen ?? 0 : 0));

  const active: InspectorTab = changesOpen ? 'changes' : workspacesOpen ? 'workspaces' : learnOpen && learnEnabled ? 'learn' : 'commands';

  const openTab = (id: InspectorTab) => {
    if (id === active) return;
    if (id === 'changes') toggleChanges();
    else if (id === 'workspaces') toggleWorkspaces();
    else if (id === 'learn') toggleLearn();
    else toggleHints();
  };
  const close = () => {
    if (changesOpen) toggleChanges();
    else if (workspacesOpen) toggleWorkspaces();
    else if (hintsOpen) toggleHints();
    else if (learnOpen) toggleLearn();
  };

  return (
    <div className="h-full flex flex-col">
      {/* Same recessed track as the sidebar navigator; only the active tab
          shows its name so the row always fits (`.inspector-tab*`). */}
      <div className="flex items-center gap-1.5 p-2">
        <div className="inspector-tabs flex-1 min-w-0" role="group" aria-label="Inspector">
          {TABS.filter((t) => t.id !== 'learn' || learnEnabled).map(({ id, label, Icon, tone }) => {
            const on = active === id;
            return (
              <Tooltip key={id} label={label} disabled={on}>
                <button
                  onClick={() => openTab(id)}
                  aria-pressed={on}
                  aria-label={label}
                  data-tone={tone}
                  className="inspector-tab"
                >
                  <Icon size={14} strokeWidth={on ? 2 : 1.75} />
                  {on && <span className="inspector-tab-label">{label}</span>}
                  {id === 'learn' && unseen > 0 && <span className="inspector-tab-badge">{unseen}</span>}
                </button>
              </Tooltip>
            );
          })}
        </div>
        <Tooltip label="Close inspector">
          <button
            onClick={close}
            aria-label="Close inspector"
            className="w-7 h-8 rounded-lg flex items-center justify-center flex-shrink-0 text-text-tertiary hover:text-text-secondary hover:bg-fill-hover active:scale-95 transition-[background-color,color,transform] duration-100"
          >
            <X size={14} />
          </button>
        </Tooltip>
      </div>
      <div className="flex-1 min-h-0 overflow-hidden">
        {active === 'changes' && <FileChangesPanel />}
        {active === 'workspaces' && <WorkspacesPanel />}
        {active === 'commands' && <HintsPanel />}
        {active === 'learn' && <LearnPanel />}
      </div>
    </div>
  );
}
