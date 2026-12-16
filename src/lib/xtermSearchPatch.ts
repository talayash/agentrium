import type { Terminal } from '@xterm/xterm';
import type { SearchAddon } from '@xterm/addon-search';

interface SearchPosition {
  startRow: number;
  startCol: number;
}

type FindInLine = (term: string, pos: SearchPosition, opts?: object, isReverse?: boolean) => unknown;

/**
 * @xterm/addon-search 0.16 `SearchEngine._findInLine` handles a wrapped start
 * row by stepping up one row and calling itself again, once per wrapped row.
 * A single logical line that wraps over thousands of rows (minified JSON, a
 * base64 blob, a long log line) therefore overflows the stack:
 * "RangeError: Maximum call stack size exceeded" at `_findInLine`, seen in
 * telemetry on 1.46.0.
 *
 * This walks up to the start of the logical line in a loop first, with the
 * same row/col bookkeeping the recursion does, so the original method never
 * recurses. Reverse searches return early on a wrapped row and are untouched.
 * If a future addon version renames the private engine, this is a no-op.
 */
export function patchSearchRecursion(addon: SearchAddon, terminal: Terminal): void {
  const engine = (addon as unknown as { _engine?: { _findInLine?: FindInLine } })._engine;
  const original = engine?._findInLine;
  if (!engine || typeof original !== 'function') {
    return;
  }
  engine._findInLine = function (term, pos, opts = {}, isReverse = false) {
    if (!isReverse) {
      const buffer = terminal.buffer.active;
      while (buffer.getLine(pos.startRow)?.isWrapped) {
        pos.startRow--;
        pos.startCol += terminal.cols;
      }
    }
    return original.call(this, term, pos, opts, isReverse);
  };
}
