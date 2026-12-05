import { describe, expect, it } from 'vitest';
import { CLAUDE_NEWLINE_SEQUENCE, shiftEnterSequence } from './shiftEnter';

const key = (over: Partial<KeyboardEvent> = {}) => ({
  key: 'Enter',
  shiftKey: true,
  ctrlKey: false,
  altKey: false,
  metaKey: false,
  isComposing: false,
  ...over,
});

describe('shiftEnterSequence', () => {
  it('sends ESC+CR for Shift+Enter in a Claude Code terminal', () => {
    expect(shiftEnterSequence(key(), 'claude')).toBe('\x1b\r');
    expect(CLAUDE_NEWLINE_SEQUENCE).toBe('\x1b\r');
  });

  it('leaves plain Enter to xterm', () => {
    expect(shiftEnterSequence(key({ shiftKey: false }), 'claude')).toBeNull();
  });

  it.each(['ctrlKey', 'altKey', 'metaKey'] as const)('leaves Shift+Enter with %s to xterm', (mod) => {
    expect(shiftEnterSequence(key({ [mod]: true }), 'claude')).toBeNull();
  });

  it('leaves Shift+Enter alone while an IME composition is active', () => {
    expect(shiftEnterSequence(key({ isComposing: true }), 'claude')).toBeNull();
  });

  it('ignores other keys', () => {
    expect(shiftEnterSequence(key({ key: 'a' }), 'claude')).toBeNull();
  });

  it.each(['codex', 'cursor', 'antigravity', 'custom:foo', undefined] as const)(
    'keeps the default for agent %s',
    (agent) => {
      expect(shiftEnterSequence(key(), agent)).toBeNull();
    },
  );
});
