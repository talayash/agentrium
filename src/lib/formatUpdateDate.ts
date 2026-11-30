/** Human-readable release time for the update popup. The updater hands back an
 *  ISO-ish timestamp ("2026-11-30T12:49:26.776Z"); show it in the user's local
 *  time without seconds ("Nov 30, 2026, 2:49 PM"), since two releases can land
 *  on the same day. A date-only value has no time to show, so it stays a date.
 *  Anything unparseable is returned untouched rather than hidden. */
export function formatUpdateDate(raw: string): string {
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(raw.trim());
  return d.toLocaleString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    ...(dateOnly ? { timeZone: 'UTC' } : { hour: 'numeric', minute: '2-digit' }),
  });
}
