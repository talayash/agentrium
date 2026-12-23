import { useLimitSessions } from '../hooks/useUsageLimits';
import { accountReadings, formatReset, percentLeft, windowLabel } from '../lib/usageLimits';
import { specFor } from '../lib/agents';
import { WARN_AT, CRIT_AT } from '../lib/contextMeter';

/** Status bar: quota left per agent, for the window closest to running out. */
export function LimitStatus() {
  const { sessions, now } = useLimitSessions();
  const readings = accountReadings(sessions, now);
  if (readings.length === 0) return null;
  return (
    <div className="flex items-center gap-3 px-1 tabular-nums text-text-tertiary" role="group" aria-label="Usage limits">
      {readings.map(({ agent, windows }) => {
        const [tightest] = windows;
        const name = specFor(agent).displayName;
        const color = tightest.used_percent >= CRIT_AT ? 'var(--error)' : tightest.used_percent >= WARN_AT ? 'var(--warning)' : undefined;
        const detail = windows
          .map((w) => `${windowLabel(w.window_minutes)}: ${percentLeft(w)}% left${w.resets_at ? `, resets ${formatReset(w.resets_at, now)}` : ''}`)
          .join('\n');
        return (
          <span key={agent} title={`${name}\n${detail}`} style={{ color }} data-limit-agent={agent}>
            {name} {percentLeft(tightest)}% left{tightest.resets_at ? ` · resets ${formatReset(tightest.resets_at, now)}` : ''}
          </span>
        );
      })}
    </div>
  );
}
