import { describe, expect, it } from 'vitest';
import { formatUpdateDate } from './formatUpdateDate';

describe('formatUpdateDate', () => {
  it('shows an ISO timestamp as date and time in local time, without seconds', () => {
    const raw = '2026-11-30T12:49:26.776Z';
    const out = formatUpdateDate(raw);
    expect(out).toMatch(/^[A-Z][a-z]{2} \d{1,2}, 2026, \d{1,2}:\d{2}\s?[AP]M$/);
    expect(out).not.toMatch(/:26|776/);
  });
  it('keeps a date-only string as a date', () => {
    expect(formatUpdateDate('2026-09-15')).toBe('Sep 15, 2026');
  });
  it('returns unparseable input unchanged', () => {
    expect(formatUpdateDate('soon')).toBe('soon');
  });
});
