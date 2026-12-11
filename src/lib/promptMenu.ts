// Reads an agent's on-screen selection menu (permission prompts, approval
// menus, pickers) so the sidebar inbox can show the question and answer it
// with one click.
//
// Answering writes arrow keys and Enter into the PTY, the same keys a person
// would press. Callers must re-read the screen and confirm with `sameMenu`
// right before sending, so keys never land on a prompt that has changed.

export interface PromptMenu {
  /** The question above the options, or null when none is visible. */
  question: string | null;
  /** Option labels without their number or cursor, top to bottom. */
  options: string[];
  /** 0-based index of the option the cursor is on. */
  cursor: number;
}

const UP = '\x1b[A';
const DOWN = '\x1b[B';
const ENTER = '\r';

/** How far above the first option the question may sit. */
const QUESTION_LOOKBACK = 6;

/** Drop a box frame (`│ … │`) around a line, keeping its indent. */
function unframe(line: string): string {
  return line.replace(/^\s*[│|]/, '').replace(/\s*[│|]\s*$/, '').trimEnd();
}

/** A line drawn only from box or rule characters. */
const FRAME_ONLY = /^[\s─━═╭╮╰╯┌┐└┘├┤┬┴┼-]*$/;

const NUMBERED = /^(?:([❯›])\s*)?(\d+)\.\s+(\S.*)$/;
const CURSOR = /^(\s*[❯›]\s+)(\S.*)$/;

interface Found { start: number; options: string[]; cursor: number }

/**
 * The newest selection menu on screen. Two shapes are read:
 *  - numbered (`❯ 1. Yes` / `2. No`): numbered from 1 with no gaps;
 *  - unnumbered (`❯ No, exit` / `Yes, I trust this folder`): adjacent lines
 *    whose text starts in the same column as the cursor line's.
 * Either needs at least two options and a `❯`/`›` cursor on one: the cursor
 * is what tells a live picker apart from a list left in a finished reply.
 * Callers only parse a screen the poller already classified as waiting.
 */
export function parsePromptMenu(lines: string[]): PromptMenu | null {
  const clean = lines.map(unframe);
  const candidates = [numberedMenu(clean), unnumberedMenu(clean)].filter((m): m is Found => m !== null);
  if (candidates.length === 0) return null;
  const menu = candidates.reduce((a, b) => (b.start > a.start ? b : a));
  return { question: findQuestion(clean, menu.start), options: menu.options, cursor: menu.cursor };
}

function numberedMenu(clean: string[]): Found | null {
  let start = -1;
  let options: string[] = [];
  let cursor = -1;
  let broken = false;

  clean.forEach((raw, i) => {
    const m = NUMBERED.exec(raw.trim());
    if (!m) return;
    const n = Number(m[2]);
    if (n === 1) {
      start = i;
      options = [m[3]!.trim()];
      cursor = m[1] ? 0 : -1;
      broken = false;
    } else if (start >= 0 && !broken && n === options.length + 1) {
      if (m[1]) cursor = options.length;
      options.push(m[3]!.trim());
    } else {
      broken = true;
    }
  });

  if (start < 0 || broken || options.length < 2 || cursor < 0) return null;
  return { start, options, cursor };
}

function unnumberedMenu(clean: string[]): Found | null {
  for (let i = clean.length - 1; i >= 0; i--) {
    const m = CURSOR.exec(clean[i]!);
    if (!m || NUMBERED.test(clean[i]!.trim())) continue;
    const col = m[1]!.length;
    const aligned = (line: string | undefined) =>
      line !== undefined && line.length > col && /^\s*$/.test(line.slice(0, col)) && line[col] !== ' ' && !CURSOR.test(line);
    let first = i;
    while (aligned(clean[first - 1])) first--;
    let last = i;
    while (aligned(clean[last + 1])) last++;
    if (last === first) return null;
    const options = clean.slice(first, last + 1).map((l, k) => (first + k === i ? m[2]! : l).trim());
    return { start: first, options, cursor: i - first };
  }
  return null;
}

function findQuestion(clean: string[], optionStart: number): string | null {
  const above: string[] = [];
  for (let i = optionStart - 1; i >= 0 && above.length < QUESTION_LOOKBACK; i--) {
    const line = clean[i]!.trim();
    if (line === '' || FRAME_ONLY.test(line)) continue;
    above.push(line);
  }
  const asking = above.find((l) => l.includes('?'));
  return asking ? asking.slice(0, asking.indexOf('?') + 1) : above[0] ?? null;
}

/** Keys that move the cursor to `index` and confirm it. */
export function menuKeys(menu: PromptMenu, index: number): string[] {
  if (!Number.isInteger(index) || index < 0 || index >= menu.options.length) {
    throw new Error(`Option ${index + 1} is not in this menu`);
  }
  const delta = index - menu.cursor;
  const step = delta > 0 ? DOWN : UP;
  return [...Array<string>(Math.abs(delta)).fill(step), ENTER];
}

export function sameMenu(a: PromptMenu | null | undefined, b: PromptMenu | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.question === b.question && a.cursor === b.cursor
    && a.options.length === b.options.length && a.options.every((o, i) => o === b.options[i]);
}
