import { useEffect, useState } from 'react';
import { specFor, type AgentKind, type QuickArg } from '../lib/agents';
import { parseArgsText, quickArgState, removeQuickArg, setQuickArg } from '../lib/quickArgs';
import { ArgsDocsLink } from './ArgsDocsLink';

interface Props {
  agent: AgentKind;
  args: string[];
  onChange: (args: string[]) => void;
  /** Classes for the textarea, so each modal keeps its own surface colours. */
  textareaClassName: string;
  placeholder?: string;
  labelClassName?: string;
}

const fieldCls =
  'h-7 rounded-md bg-elevation-1 ring-1 ring-seam px-2 text-text-primary text-[12px] font-mono focus:outline-none focus:ring-2 focus:ring-accent-primary/45';

/**
 * Args textarea (one argument per line) plus the agent's Quick-add tick-boxes.
 * The textarea keeps its raw text locally: round-tripping through the parsed
 * array drops empty lines, which swallowed every Enter keypress.
 */
export function ArgsEditor({ agent, args, onChange, textareaClassName, placeholder, labelClassName }: Props) {
  const spec = specFor(agent);
  const [text, setText] = useState(args.join('\n'));
  // Values typed for an unticked flag, so unticking and re-ticking keeps them.
  const [drafts, setDrafts] = useState<Record<string, string>>({});

  // Parent replaced the args (profile switch, quick-add): adopt them, but
  // leave the raw text alone when it already parses to the same list.
  const argsKey = args.join('\n');
  useEffect(() => {
    setText((cur) => (parseArgsText(cur).join('\n') === argsKey ? cur : argsKey));
  }, [argsKey]);

  const emit = (next: string[]) => {
    setText(next.join('\n'));
    onChange(next);
  };

  const quick = spec.quickArgs ?? [];
  const valueFor = (q: QuickArg, st: { value: string | null }) =>
    st.value !== null ? st.value : drafts[q.flag] ?? q.value?.default ?? '';

  return (
    <div>
      <div className="flex items-baseline justify-between mb-1.5">
        <label htmlFor="args-textarea" className={labelClassName ?? 'block text-text-secondary text-[12px]'}>
          {spec.displayName} Arguments (one per line)
        </label>
        <ArgsDocsLink agent={agent} />
      </div>

      {quick.length > 0 && (
        <fieldset className="mb-3 space-y-1.5">
          <legend className="text-text-tertiary text-[11px] font-semibold uppercase tracking-wide mb-1.5">Quick add</legend>
          {quick.map((q) => {
            const st = quickArgState(q, parseArgsText(text));
            const value = valueFor(q, st);
            const blocked = !!q.value && !st.checked && value.trim() === '';
            return (
              <div key={q.flag} className="flex items-start gap-3 rounded-lg bg-elevation-2 ring-1 ring-seam px-3 py-2.5">
                <input
                  type="checkbox"
                  aria-label={q.flag}
                  checked={st.checked}
                  disabled={blocked}
                  onChange={(e) => {
                    const cur = parseArgsText(text);
                    emit(e.target.checked ? setQuickArg(q, cur, value.trim()) : removeQuickArg(q, cur));
                  }}
                  className="mt-1.5 h-4 w-4 shrink-0 cursor-pointer accent-[var(--accent-primary)]"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 min-h-7">
                    <code className="text-text-primary text-[13px] font-mono">{q.flag}</code>
                    {q.value?.kind === 'text' && (
                      <input
                        type="text"
                        aria-label={q.value.label}
                        value={value}
                        spellCheck={false}
                        onChange={(e) => {
                          const v = e.target.value;
                          setDrafts((d) => ({ ...d, [q.flag]: v }));
                          if (!st.checked) return;
                          const cur = parseArgsText(text);
                          emit(v.trim() ? setQuickArg(q, cur, v.trim()) : removeQuickArg(q, cur));
                        }}
                        className={`${fieldCls} w-44`}
                      />
                    )}
                    {q.value?.kind === 'select' && (
                      <select
                        aria-label={q.value.label}
                        value={value}
                        onChange={(e) => {
                          const v = e.target.value;
                          setDrafts((d) => ({ ...d, [q.flag]: v }));
                          if (st.checked) emit(setQuickArg(q, parseArgsText(text), v));
                        }}
                        className={fieldCls}
                      >
                        {(q.value.options ?? []).map((o) => <option key={o} value={o}>{o}</option>)}
                      </select>
                    )}
                  </div>
                  <p className="text-text-tertiary text-[11px] mt-0.5">{q.description}</p>
                </div>
              </div>
            );
          })}
        </fieldset>
      )}

      <textarea
        id="args-textarea"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          onChange(parseArgsText(e.target.value));
        }}
        spellCheck={false}
        className={textareaClassName}
        placeholder={placeholder ?? spec.defaultArgsHint}
      />
    </div>
  );
}
