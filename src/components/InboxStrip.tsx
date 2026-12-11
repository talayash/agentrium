import { useState } from 'react';
import { useTerminalStore } from '../store/terminalStore';
import { useSessionAttentionStore } from '../store/sessionAttentionStore';
import { usePromptMenuStore } from '../store/promptMenuStore';
import { useInboxSummary } from '../hooks/useInboxSummary';
import { menuKeys, parsePromptMenu, sameMenu } from '../lib/promptMenu';
import { readBufferTail } from '../lib/terminalScreen';
import { sessionDisplayName } from '../lib/sessionContext';
import { reportInvokeFailure } from '../lib/errorReporter';
import { toast } from '../store/toastStore';
import { BrandIcon } from './BrandIcon';

/** Same depth the session-state poller reads, so both see the same menu. */
const SCREEN_ROWS = 15;
/** More options than this and the row only offers "open the session". */
const MAX_REPLIES = 3;

/**
 * Switchboard inbox: the sessions blocked on the user, above the session
 * list, with the prompt's options as one-click replies. The session list
 * below never reorders (grouped cards that jumped on every state change were
 * reverted in 09470df); only this strip changes, and only while something
 * waits. The focused session is left out: its prompt is already in view.
 */
export function InboxStrip() {
  const { needs } = useInboxSummary();
  const activeTerminalId = useTerminalStore((s) => s.activeTerminalId);
  const ids = needs.filter((id) => id !== activeTerminalId);
  if (ids.length === 0) return null;

  return (
    <section aria-labelledby="inbox-strip-title" className="inbox-strip mx-2 mb-2 rounded-[10px] flex-shrink-0 max-h-[45%] overflow-y-auto overscroll-contain">
      <h3 id="inbox-strip-title" className="flex items-center gap-1.5 px-3 pt-2 pb-1 text-[12px] font-semibold inbox-strip-title">
        Needs you
        <span className="tabular-nums font-medium">{ids.length}</span>
      </h3>
      <ul className="pb-1">
        {ids.map((id) => <InboxRow key={id} id={id} />)}
      </ul>
    </section>
  );
}

function InboxRow({ id }: { id: string }) {
  const terminal = useTerminalStore((s) => s.terminals.get(id));
  const menu = usePromptMenuStore((s) => s.menus.get(id));
  const [sending, setSending] = useState(false);
  if (!terminal) return null;
  const name = sessionDisplayName(terminal);

  const open = () => {
    useSessionAttentionStore.getState().acknowledge(id);
    useTerminalStore.getState().setActiveTerminal(id);
  };

  const reply = async (index: number) => {
    if (sending || !menu) return;
    // Re-read the screen: the prompt may have been answered or replaced in
    // the terminal since the last poll. Keys go only to the menu shown here.
    const xterm = useTerminalStore.getState().terminals.get(id)?.xterm;
    const onScreen = xterm ? parsePromptMenu(readBufferTail(xterm, SCREEN_ROWS)) : null;
    if (!sameMenu(onScreen, menu)) {
      toast.info('The prompt changed', 'Open the session to see what it is asking now.');
      return;
    }
    setSending(true);
    try {
      await useTerminalStore.getState().sendKeySequence(id, menuKeys(menu, index));
      useSessionAttentionStore.getState().acknowledge(id);
    } catch (err) {
      toast.error('Could not send your reply', 'Open the session and answer the prompt there.');
      reportInvokeFailure('write_to_terminal', err);
    } finally {
      setSending(false);
    }
  };

  const replies = menu && menu.options.length <= MAX_REPLIES ? menu.options : null;

  return (
    <li className="px-1">
      <button
        type="button"
        onClick={open}
        aria-label={`Open ${name}`}
        className="w-full text-left rounded-lg px-2 py-1.5 hover:bg-fill-hover transition-colors flex items-start gap-2 min-w-0"
      >
        <span className="mt-[2px] flex-shrink-0" aria-hidden="true"><BrandIcon kind={terminal.config.agent} size={12} /></span>
        <span className="min-w-0 flex-1">
          <span className="block text-[12.5px] font-medium text-text-primary truncate">{name}</span>
          <span className="block text-[11.5px] inbox-strip-question truncate" title={menu?.question ?? undefined}>
            {menu?.question ?? 'Waiting for your input'}
          </span>
        </span>
      </button>
      {replies && (
        <div className="flex flex-wrap gap-1 px-2 pb-1.5 pl-[28px]" role="group" aria-label={`Reply to ${name}`}>
          {replies.map((label, i) => (
            <button
              key={`${i}-${label}`}
              type="button"
              disabled={sending}
              onClick={() => { void reply(i); }}
              title={label}
              className="inbox-reply max-w-full truncate h-6 px-2 rounded-md text-[11.5px] font-medium disabled:opacity-50 disabled:cursor-default"
            >
              {label}
            </button>
          ))}
        </div>
      )}
    </li>
  );
}
