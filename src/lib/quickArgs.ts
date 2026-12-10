import type { QuickArg } from './agents';

/** Textarea text -> args. One argument per line; blank lines are dropped. */
export function parseArgsText(text: string): string[] {
  return text.split('\n').map((l) => l.trim()).filter(Boolean);
}

/** The value part of `line` when it is `flag`, `flag value` or `flag=value`;
 *  null when the line is some other flag (so `--model` never matches
 *  `--model-foo`). A bare flag yields ''. */
export function matchFlag(line: string, flag: string): string | null {
  const t = line.trim();
  if (t === flag) return '';
  if (t.startsWith(`${flag}=`)) return t.slice(flag.length + 1).trim();
  if (t.startsWith(flag) && /\s/.test(t[flag.length])) return t.slice(flag.length).trim();
  return null;
}

export function quickArgLine(q: QuickArg, value: string): string {
  return q.value ? `${q.flag} ${value}` : q.flag;
}

/** Current state of one Quick-add flag in `args`. */
export function quickArgState(q: QuickArg, args: string[]): { checked: boolean; value: string | null } {
  for (const line of args) {
    const v = matchFlag(line, q.flag);
    if (v !== null) return { checked: true, value: v };
  }
  return { checked: false, value: null };
}

/** Add the flag (or rewrite its first line in place when present). */
export function setQuickArg(q: QuickArg, args: string[], value: string): string[] {
  const line = quickArgLine(q, value);
  let replaced = false;
  const next = args.flatMap((l) => {
    if (matchFlag(l, q.flag) === null) return [l];
    if (replaced) return [];
    replaced = true;
    return [line];
  });
  return replaced ? next : [...next, line];
}

/** Remove every line of the flag. */
export function removeQuickArg(q: QuickArg, args: string[]): string[] {
  return args.filter((l) => matchFlag(l, q.flag) === null);
}
