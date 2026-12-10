import { ExternalLink } from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { reportInvokeFailure } from '../lib/errorReporter';
import { toast } from '../store/toastStore';
import { specFor, type AgentKind } from '../lib/agents';

/** "See available arguments" link next to the args textarea. Renders nothing
 *  for agents without a verified docs URL (e.g. custom agents). */
export function ArgsDocsLink({ agent }: { agent: AgentKind }) {
  const url = specFor(agent).argsDocsUrl;
  if (!url) return null;
  return (
    <button
      type="button"
      onClick={() => {
        invoke('open_external_url', { url }).catch((err) => {
          toast.error('Could not open docs', String(err));
          reportInvokeFailure('open_external_url', err);
        });
      }}
      title={url}
      className="inline-flex items-center gap-1 text-[11px] text-accent-primary hover:underline"
    >
      Available arguments <ExternalLink size={11} strokeWidth={1.75} />
    </button>
  );
}
