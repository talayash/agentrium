import { describe, it, expect } from 'vitest';
import { Terminal } from '@xterm/xterm';
import { SearchAddon } from '@xterm/addon-search';
import { patchSearchRecursion } from './xtermSearchPatch';

const COLS = 20;
// One logical line wrapping over far more rows than the JS stack can recurse.
const WRAPPED_ROWS = 60_000;

interface Match {
  term: string;
  row: number;
  col: number;
}
type Engine = { find(term: string, row: number, col: number, opts?: object): Match | undefined };

function write(term: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => term.write(data, resolve));
}

// The selection path needs a DOM-opened terminal; the engine is what recurses.
function engineOf(addon: SearchAddon): Engine {
  return (addon as unknown as { _engine: Engine })._engine;
}

async function setup(data: string, patch: boolean, scrollback = 1000) {
  const term = new Terminal({ cols: COLS, rows: 5, scrollback, allowProposedApi: true });
  const addon = new SearchAddon();
  term.loadAddon(addon);
  if (patch) {
    patchSearchRecursion(addon, term);
  }
  await write(term, data);
  return { term, engine: engineOf(addon) };
}

const HUGE_LINE = 'x'.repeat(COLS * WRAPPED_ROWS) + 'NEEDLE\r\nend';

describe('patchSearchRecursion', () => {
  it('reproduces the stack overflow without the patch', async () => {
    const { term, engine } = await setup(HUGE_LINE, false, WRAPPED_ROWS + 100);
    // Start on the last wrapped row of the giant line, as findNext does from a selection.
    expect(() => engine.find('NEEDLE', WRAPPED_ROWS, 0)).toThrow(RangeError);
    term.dispose();
  });

  it('finds a match at the end of a very long wrapped line', async () => {
    const { term, engine } = await setup(HUGE_LINE, true, WRAPPED_ROWS + 100);
    const match = engine.find('NEEDLE', WRAPPED_ROWS, 0);
    expect(match).toMatchObject({ term: 'NEEDLE', row: WRAPPED_ROWS, col: 0 });
    term.dispose();
  });

  it('returns the same results as the unpatched engine on short wrapped lines', async () => {
    const data = 'alpha beta\r\n' + 'y'.repeat(COLS + 5) + 'gamma\r\nalpha';
    const plain = await setup(data, false);
    const patched = await setup(data, true);
    for (const [q, row, col] of [['gamma', 0, 0], ['gamma', 2, 3], ['alpha', 1, 0], ['beta', 0, 2]] as const) {
      expect(patched.engine.find(q, row, col)).toEqual(plain.engine.find(q, row, col));
    }
    expect(patched.engine.find('gamma', 2, 3)).toMatchObject({ row: 2, col: 5 });
    plain.term.dispose();
    patched.term.dispose();
  });

  it('is a no-op when the addon has no engine', () => {
    const term = new Terminal();
    expect(() => patchSearchRecursion(new SearchAddon(), term)).not.toThrow();
    term.dispose();
  });
});
