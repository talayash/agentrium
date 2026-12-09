// One-line "what is the agent doing now" for a busy session, read from the
// terminal screen so it works in every view mode without tailing transcripts.
// Recorded against Claude Code 2.1.340 (tool calls `● Name(arg)`, progress
// lines `Running 1 shell command…`, spinner `✻ Word… (3s)`) and Codex's
// `• Running …` / `• Working (…)` lines.

/** A Claude spinner (`✻ Nucleating… (3s)`) or Codex's `• Working (…)`. A
 *  finished turn (`✻ Crunched for 15s`) has no ellipsis and does not match. */
const SPINNER = /^(?:[✢✶✻✳✽·*]\s+[A-Z][a-z]+…|•\s+Working\s*\()/;

/** A submitted prompt echoed above the work (`❯ fix the tests`). */
const PROMPT_ECHO = /^[❯›]\s+\S/;

const TOOL_CALL = /^(?:[●⏺•]\s*)?([A-Z][A-Za-z]+)\((.*)\)$/;

const PROGRESS = /^(?:[●⏺•]\s*)?((?:Running|Reading|Searching|Writing|Editing|Updating|Fetching|Listing|Finding|Exploring|Creating|Deleting|Installing|Building|Testing)\b.*?)(?:…|\.{3})?(?:\s*\(ctrl\+o[^)]*\))?$/;

/** Longest line taken as progress text; longer ones are reply prose. */
const MAX_PROGRESS = 80;

function basename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '');
  return trimmed.slice(Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1) || trimmed;
}

function unquote(s: string): string {
  return s.trim().replace(/^["'`](.*)["'`]$/, '$1');
}

function host(url: string): string {
  try { return new URL(url).host; } catch { return url; }
}

function describeTool(name: string, rawArg: string): string | null {
  const arg = unquote(rawArg);
  switch (name) {
    case 'Bash': case 'PowerShell': return `Running ${arg}`;
    case 'Write': return `Writing ${basename(arg)}`;
    case 'Edit': case 'MultiEdit': case 'Update': case 'NotebookEdit': return `Editing ${basename(arg)}`;
    case 'Read': case 'NotebookRead': return `Reading ${basename(arg)}`;
    case 'Grep': case 'Search': return `Searching for ${arg}`;
    case 'Glob': return `Finding ${arg}`;
    case 'WebFetch': case 'Fetch': return `Fetching ${host(arg)}`;
    case 'WebSearch': return 'Searching the web';
    case 'Task': case 'Agent': return 'Running a subagent';
    default: return null;
  }
}

function describeLine(line: string): string | null {
  const tool = TOOL_CALL.exec(line);
  if (tool) return describeTool(tool[1]!, tool[2]!);
  const progress = PROGRESS.exec(line);
  if (progress && line.length <= MAX_PROGRESS) return progress[1]!.trim();
  return null;
}

/**
 * The newest activity of the current turn, or "Thinking" when only the
 * spinner shows, or null when the screen shows no work. Reads bottom-up and
 * stops at the echoed prompt above the spinner, so tool lines from an earlier
 * turn are never reported. A `❯ text` line below the spinner is the input box
 * (typed or suggested text), not the prompt that started this turn.
 */
export function describeActivity(lines: string[]): string | null {
  let spinner = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (line === '') continue;
    if (SPINNER.test(line)) { spinner = true; continue; }
    if (PROMPT_ECHO.test(line)) {
      if (spinner) break;
      continue;
    }
    const text = describeLine(line);
    if (text) return text;
  }
  return spinner ? 'Thinking' : null;
}
