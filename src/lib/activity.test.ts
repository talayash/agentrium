import { describe, expect, it } from 'vitest';
import { describeActivity } from './activity';

// Screen lines recorded from Claude Code 2.1.340 in a live QA session (2026-12-09).
const prompt = '❯ Create notes.md with three short lines, then run dir';

describe('describeActivity, Claude Code', () => {
  it('names a tool call by what it does', () => {
    expect(describeActivity([prompt, '● Write(notes.md)', '✢ Nucleating… (4s)'])).toBe('Writing notes.md');
    expect(describeActivity([prompt, '● Update(src/components/WhatsNewModal.tsx)'])).toBe('Editing WhatsNewModal.tsx');
    expect(describeActivity([prompt, 'Update(notes.md)', '✻ Nucleating… (12s)'])).toBe('Editing notes.md');
    expect(describeActivity([prompt, '● Read(C:\\repo\\src\\lib\\auth.rs)'])).toBe('Reading auth.rs');
    expect(describeActivity([prompt, '● Bash(npm run test:run -- sync)'])).toBe('Running npm run test:run -- sync');
    expect(describeActivity([prompt, '● Grep("retry")'])).toBe('Searching for retry');
    expect(describeActivity([prompt, '● WebFetch(https://docs.rs/tokio/latest)'])).toBe('Fetching docs.rs');
    expect(describeActivity([prompt, '● Task(Find the flaky test)'])).toBe('Running a subagent');
  });

  it('uses progress lines as they are, without the ellipsis', () => {
    expect(describeActivity([prompt, '● Running 1 shell command…', '✻ Nucleating… (5s)'])).toBe('Running 1 shell command');
    expect(describeActivity([prompt, 'Searching for 2 patterns…'])).toBe('Searching for 2 patterns');
    expect(describeActivity([prompt, '● Reading notes.md', '  ⎿  notes.md'])).toBe('Reading notes.md');
  });

  it('takes the newest activity on screen', () => {
    const lines = [prompt, '● Write(notes.md)', '  ⎿  Wrote 3 lines to notes.md', '● Running 1 shell command…', '✢ Nucleating… (5s)'];
    expect(describeActivity(lines)).toBe('Running 1 shell command');
  });

  it('says Thinking when only the spinner is on screen', () => {
    expect(describeActivity([prompt, '✻ Nucleating… (3s · ↓ 131 tokens · thinking)', '❯', '⏵⏵ auto mode on'])).toBe('Thinking');
  });

  it('ignores tool lines from before the newest prompt', () => {
    const lines = ['● Write(old.md)', '❯ now fix the tests', '✶ Nucleating…'];
    expect(describeActivity(lines)).toBe('Thinking');
  });

  it('does not read reply prose or a finished turn as activity', () => {
    expect(describeActivity([prompt, '● Line 2 of notes.md now says edited. All 5 steps are done:'])).toBeNull();
    expect(describeActivity([prompt, '✻ Crunched for 15s · done 10:12 AM', '❯ delete notes.md'])).toBeNull();
    expect(describeActivity(['Searched for 2 patterns, read 1 file'])).toBeNull();
  });
});

describe('describeActivity, Codex', () => {
  it('reads Codex bullet lines and its working spinner', () => {
    expect(describeActivity(['› fix it', '• Running npm test', '• Working (12s • esc to interrupt)'])).toBe('Running npm test');
    expect(describeActivity(['› fix it', '• Working (3s • esc to interrupt)'])).toBe('Thinking');
  });
});
