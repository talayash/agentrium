import { useState } from 'react';
import { useTerminalStore } from '../store/terminalStore';
import { useUsageLimitStore } from '../store/usageLimitStore';
import { useSessionAttentionStore } from '../store/sessionAttentionStore';
import { useLimitSessions } from '../hooks/useUsageLimits';
import { canScheduleResume, formatReset, limitedSessions, windowLabel, type LimitSession } from '../lib/usageLimits';
import { getLastSubmissionAt } from '../lib/terminalActivity';
import { sessionDisplayName } from '../lib/sessionContext';
import { BrandIcon } from './BrandIcon';
import { HandoffModal } from './HandoffModal';

/** Sessions stopped at a usage limit: when it resets, and what to do meanwhile. */
export function LimitStrip() {
  const { sessions, now } = useLimitSessions();
  const resumes = useUsageLimitStore((s) => s.resumes);
  const [handoffId, setHandoffId] = useState<string | null>(null);
  const limited = new Set(limitedSessions(sessions, now).map((s) => s.id));
  // A scheduled session stays listed through the short wait after the reset.
  const rows = sessions.filter((s) => limited.has(s.id) || resumes[s.id]);

  return (
    <>
      {rows.length > 0 && (
        <section aria-labelledby="limit-strip-title" className="limit-strip mx-2 mb-2 rounded-[10px] flex-shrink-0 max-h-[35%] overflow-y-auto overscroll-contain">
          <h3 id="limit-strip-title" className="flex items-center gap-1.5 px-3 pt-2 pb-1 text-[12px] font-semibold limit-strip-title">
            At usage limit
            <span className="tabular-nums font-medium">{rows.length}</span>
          </h3>
          <ul className="pb-1">
            {rows.map((s) => <LimitRow key={s.id} session={s} now={now} onHandoff={() => setHandoffId(s.id)} />)}
          </ul>
        </section>
      )}
      {handoffId && <HandoffModal sourceId={handoffId} onClose={() => setHandoffId(null)} />}
    </>
  );
}

const ACTION = 'limit-action h-6 px-2 rounded-md text-[11.5px] font-medium';

function LimitRow({ session, now, onHandoff }: { session: LimitSession; now: number; onHandoff: () => void }) {
  const { id } = session;
  const terminal = useTerminalStore((s) => s.terminals.get(id));
  const scheduled = useUsageLimitStore((s) => s.resumes[id]);
  if (!terminal) return null;
  const name = sessionDisplayName(terminal);
  const { hit } = session.limits;
  const resetsAt = scheduled?.resetsAt ?? hit?.resets_at ?? null;
  const when = resetsAt === null ? null : formatReset(resetsAt, now);
  const detail = scheduled
    ? `Resumes at ${when}. Keep Agentrium open.`
    : `${windowLabel(hit?.window_minutes ?? null)} reached${when ? ` · resets ${when}` : ''}`;

  const open = () => {
    useSessionAttentionStore.getState().acknowledge(id);
    useTerminalStore.getState().setActiveTerminal(id);
  };

  return (
    <li className="px-1">
      <button
        type="button"
        onClick={open}
        aria-label={`Open ${name}`}
        className="w-full text-left rounded-lg px-2 py-1.5 hover:bg-fill-hover transition-colors flex items-start gap-2 min-w-0"
      >
        <span className="mt-[2px] flex-shrink-0" aria-hidden="true"><BrandIcon kind={session.agent} size={12} /></span>
        <span className="min-w-0 flex-1">
          <span className="block text-[12.5px] font-medium text-text-primary truncate">{name}</span>
          <span className="block text-[11.5px] text-text-secondary">{detail}</span>
        </span>
      </button>
      <div className="flex flex-wrap gap-1 px-2 pb-1.5 pl-[28px]" role="group" aria-label={`Limit options for ${name}`}>
        {scheduled ? (
          <button type="button" className={ACTION} onClick={() => useUsageLimitStore.getState().cancel(id)}>
            Cancel resume
          </button>
        ) : canScheduleResume(session) && (
          <button
            type="button"
            className={ACTION}
            title="Sends &quot;continue&quot; once after the reset, if the session is still idle and unused"
            onClick={() => useUsageLimitStore.getState().schedule(id, {
              resetsAt: hit!.resets_at!, submittedAt: getLastSubmissionAt(id),
            })}
          >
            Resume at {when}
          </button>
        )}
        <button type="button" className={ACTION} onClick={onHandoff}>Hand off</button>
      </div>
    </li>
  );
}
