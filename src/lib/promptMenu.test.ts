import { describe, expect, it } from 'vitest';
import { menuKeys, parsePromptMenu, sameMenu } from './promptMenu';

const claudePermission = [
  '╭───────────────────────────────────────────────╮',
  '│ Bash command                                  │',
  '│   cargo test --locked sync_client             │',
  '│ Do you want to proceed?                       │',
  '│ ❯ 1. Yes                                      │',
  "│   2. Yes, and don't ask again for cargo test  │",
  '│   3. No, and tell Claude what to do (esc)     │',
  '╰───────────────────────────────────────────────╯',
];

const codexApproval = [
  'Would you like to run the following command?',
  '$ npm run test:run',
  '› 1. Yes, proceed',
  '  2. Yes, and don\'t ask again for this command',
  '  3. No, and tell Codex what to do differently',
  'Press enter to confirm or esc to cancel',
];

describe('parsePromptMenu', () => {
  it('reads the question and options of a boxed Claude permission prompt', () => {
    const menu = parsePromptMenu(claudePermission);
    expect(menu).toEqual({
      question: 'Do you want to proceed?',
      options: ['Yes', "Yes, and don't ask again for cargo test", 'No, and tell Claude what to do (esc)'],
      cursor: 0,
    });
  });

  it('reads a Codex approval menu with the › cursor', () => {
    const menu = parsePromptMenu(codexApproval);
    expect(menu?.question).toBe('Would you like to run the following command?');
    expect(menu?.options).toHaveLength(3);
    expect(menu?.cursor).toBe(0);
  });

  it('tracks a cursor that has moved off the first option', () => {
    const lines = ['Pick one?', '  1. Red', '❯ 2. Green', '  3. Blue'];
    expect(parsePromptMenu(lines)?.cursor).toBe(1);
  });

  it('ignores a plain numbered list left in a finished reply', () => {
    expect(parsePromptMenu(['Steps:', '1. Read the file', '2. Edit it', '❯'])).toBeNull();
  });

  it('ignores a single option and numbering that does not start at 1', () => {
    expect(parsePromptMenu(['Continue?', '❯ 1. Yes'])).toBeNull();
    expect(parsePromptMenu(['Continue?', '❯ 2. Yes', '  3. No'])).toBeNull();
  });

  it('uses the newest menu when an older one is still in the scrollback', () => {
    const lines = ['Old?', '  1. A', '❯ 2. B', 'New question?', '❯ 1. Keep', '  2. Rename'];
    expect(parsePromptMenu(lines)).toEqual({ question: 'New question?', options: ['Keep', 'Rename'], cursor: 0 });
  });

  it('falls back to the nearest text line when no line is a question', () => {
    const lines = ['Select a model', '❯ 1. Sonnet', '  2. Opus'];
    expect(parsePromptMenu(lines)?.question).toBe('Select a model');
  });

  it('returns a null question when the menu is the first thing on screen', () => {
    expect(parsePromptMenu(['❯ 1. Yes', '  2. No'])?.question).toBeNull();
  });
});

describe('parsePromptMenu, unnumbered menus', () => {
  // Claude Code folder-trust prompt as read from a live QA session (2026-12-09).
  const trust = [
    '─────────────────────────────────────────────',
    ' Accessing workspace:',
    ' C:\\Users\\tal\\scratch\\qa-b',
    " Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source project, or work from your team). If not, take a moment to",
    " review what's in this folder first.",
    " Claude Code'll be able to read, edit, and execute files here.",
    ' Security guide',
    ' ❯ No, exit',
    '   Yes, I trust this folder',
    ' Enter to confirm · Esc to cancel',
  ];

  it('reads options aligned under the cursor, keeping their order', () => {
    expect(parsePromptMenu(trust)).toEqual({
      question: 'Quick safety check: Is this a project you created or one you trust?',
      options: ['No, exit', 'Yes, I trust this folder'],
      cursor: 0,
    });
  });

  it('finds the cursor below the first option', () => {
    const lines = ['Pick?', '   Red', ' ❯ Green', '   Blue', ' Enter to confirm'];
    expect(parsePromptMenu(lines)).toEqual({ question: 'Pick?', options: ['Red', 'Green', 'Blue'], cursor: 1 });
  });

  it('ignores the empty input box and a lone cursor line', () => {
    expect(parsePromptMenu(['Done.', '❯ ', '? for shortcuts'])).toBeNull();
    expect(parsePromptMenu(['Done.', ' ❯ fix the tests', ' ? for shortcuts'])).toBeNull();
  });

  it('prefers the newer of a numbered and an unnumbered menu', () => {
    const lines = ['Old?', '❯ 1. A', '  2. B', 'New?', ' ❯ Keep', '   Drop'];
    expect(parsePromptMenu(lines)?.options).toEqual(['Keep', 'Drop']);
  });
});

describe('menuKeys', () => {
  it('moves down from the cursor to the chosen option and confirms', () => {
    expect(menuKeys({ question: null, options: ['a', 'b', 'c'], cursor: 0 }, 2)).toEqual(['\x1b[B', '\x1b[B', '\r']);
  });

  it('moves up when the chosen option is above the cursor', () => {
    expect(menuKeys({ question: null, options: ['a', 'b', 'c'], cursor: 2 }, 0)).toEqual(['\x1b[A', '\x1b[A', '\r']);
  });

  it('only confirms when the cursor is already on the option', () => {
    expect(menuKeys({ question: null, options: ['a', 'b'], cursor: 1 }, 1)).toEqual(['\r']);
  });

  it('refuses an option that is not in the menu', () => {
    expect(() => menuKeys({ question: null, options: ['a', 'b'], cursor: 0 }, 2)).toThrow();
  });
});

describe('sameMenu', () => {
  it('matches equal menus and rejects a changed cursor, option or question', () => {
    const m = { question: 'Q?', options: ['a', 'b'], cursor: 0 };
    expect(sameMenu(m, { ...m, options: ['a', 'b'] })).toBe(true);
    expect(sameMenu(m, { ...m, cursor: 1 })).toBe(false);
    expect(sameMenu(m, { ...m, options: ['a', 'c'] })).toBe(false);
    expect(sameMenu(m, { ...m, question: 'Other?' })).toBe(false);
    expect(sameMenu(m, null)).toBe(false);
    expect(sameMenu(null, null)).toBe(true);
  });
});
