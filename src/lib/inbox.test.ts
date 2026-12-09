import { describe, expect, it } from 'vitest';
import { summarizeInbox, type InboxSession } from './inbox';

const s = (id: string, state: InboxSession['state'], alerting = false, status = 'Running'): InboxSession => ({ id, status, state, alerting });

describe('summarizeInbox', () => {
  it('splits sessions into needs you, working and to review', () => {
    expect(summarizeInbox([
      s('a', 'waiting', true), s('b', 'busy'), s('c', 'idle', true), s('d', 'idle'), s('e', 'busy'),
    ])).toEqual({ needs: ['a'], working: 2, review: 1 });
  });

  it('keeps the given order for sessions that need you', () => {
    expect(summarizeInbox([s('z', 'waiting'), s('a', 'waiting')]).needs).toEqual(['z', 'a']);
  });

  it('counts an alerting session that keeps redrawing as needing you', () => {
    expect(summarizeInbox([s('a', 'busy', true)])).toEqual({ needs: ['a'], working: 0, review: 0 });
  });

  it('leaves out exited sessions', () => {
    expect(summarizeInbox([s('a', 'waiting', true, 'Stopped'), s('b', 'stopped', false, 'Error')]))
      .toEqual({ needs: [], working: 0, review: 0 });
  });

  it('does not count an acknowledged finished turn', () => {
    expect(summarizeInbox([s('a', 'idle', false)]).review).toBe(0);
  });
});
