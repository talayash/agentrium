import { describe, it, expect } from 'vitest';
import { matchFlag, parseArgsText, quickArgState, removeQuickArg, setQuickArg } from './quickArgs';
import type { QuickArg } from './agents';

const model: QuickArg = { flag: '--model', description: '', value: { kind: 'text', label: 'm', default: 'opus' } };
const sw: QuickArg = { flag: '--verbose', description: '' };

describe('quickArgs', () => {
  it('parses lines, dropping blanks and trimming', () => {
    expect(parseArgsText('--a\n\n  --b x  \n')).toEqual(['--a', '--b x']);
  });
  it('matches the exact flag only', () => {
    expect(matchFlag('--model opus', '--model')).toBe('opus');
    expect(matchFlag('--model=opus', '--model')).toBe('opus');
    expect(matchFlag('--model', '--model')).toBe('');
    expect(matchFlag('--model-foo x', '--model')).toBeNull();
  });
  it('reports checked state and value', () => {
    expect(quickArgState(model, ['--x', '--model sonnet'])).toEqual({ checked: true, value: 'sonnet' });
    expect(quickArgState(model, ['--x'])).toEqual({ checked: false, value: null });
  });
  it('adds, rewrites in place and removes', () => {
    expect(setQuickArg(model, ['--x'], 'opus')).toEqual(['--x', '--model opus']);
    expect(setQuickArg(model, ['--model opus', '--x'], 'haiku')).toEqual(['--model haiku', '--x']);
    expect(setQuickArg(sw, [], '')).toEqual(['--verbose']);
    expect(removeQuickArg(model, ['--model a', '--x', '--model=b'])).toEqual(['--x']);
  });
});
