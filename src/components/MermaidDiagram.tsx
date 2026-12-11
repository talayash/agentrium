import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AlertCircle, Loader2, Maximize2, Minimize2, ZoomIn, ZoomOut } from 'lucide-react';
import type { Mermaid } from 'mermaid';
import { useAppStore } from '../store/appStore';
import { prefersLightScheme, resolveAppTheme } from '../lib/appTheme';

// Mermaid is large: load it on the first diagram, once, as its own chunk.
let mermaidPromise: Promise<Mermaid> | null = null;
function loadMermaid(): Promise<Mermaid> {
  mermaidPromise ??= import('mermaid').then((m) => m.default);
  return mermaidPromise;
}

let seq = 0;

// Mermaid keeps global config and measures text in temporary nodes under
// <body>: two renders in flight at once (several diagrams, a theme flip) can
// corrupt each other's layout. Run them strictly one after another.
let queue: Promise<unknown> = Promise.resolve();
function enqueue<T>(job: () => Promise<T>): Promise<T> {
  const run = queue.then(job, job);
  queue = run.catch(() => undefined);
  return run;
}

type RenderState =
  | { status: 'loading' }
  | { status: 'ready'; svg: string }
  | { status: 'error'; message: string };

/**
 * One ```mermaid block of the Markdown preview. `securityLevel: 'strict'`
 * makes Mermaid sanitize labels and drop click handlers / scripts, so the SVG
 * it returns is safe to inject. Re-renders when the app theme flips.
 */
export const MermaidDiagram = memo(function MermaidDiagram({ code }: { code: string }) {
  const themeMode = useAppStore((s) => s.themeMode);
  const theme = resolveAppTheme(themeMode, themeMode === 'auto' && prefersLightScheme());
  const [state, setState] = useState<RenderState>({ status: 'loading' });

  useEffect(() => {
    let cancelled = false;
    const id = `agentrium-mermaid-${++seq}`;
    setState((s) => (s.status === 'ready' ? s : { status: 'loading' }));
    enqueue(async () => {
      // Superseded before its turn (unmounted, code or theme changed): skip.
      if (cancelled) return;
      const mermaid = await loadMermaid();
      try {
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme: theme === 'light' ? 'default' : 'dark',
          fontFamily: 'inherit',
          // Mermaid 12 defaults to ELK. dagre is what GitHub, MarkText and
          // Mermaid <= 11 use, so documents look the way their authors saw them.
          layout: 'dagre',
        });
        // parse() first: a syntax error then never reaches render(), which
        // would leave its error graphic in <body>.
        await mermaid.parse(code);
        const { svg } = await mermaid.render(id, code);
        if (!cancelled) setState({ status: 'ready', svg });
      } finally {
        // render() normally removes its scratch node; make sure, on every path.
        document.getElementById(`d${id}`)?.remove();
      }
    })
      .catch((err: unknown) => {
        if (cancelled) return;
        const message = err instanceof Error ? err.message : typeof err === 'string' ? err : 'Could not render diagram';
        setState({ status: 'error', message });
      });
    return () => {
      cancelled = true;
    };
  }, [code, theme]);

  if (state.status === 'error') {
    return (
      <div className="md-mermaid-error" role="alert">
        <p>
          <AlertCircle size={12} strokeWidth={1.75} aria-hidden />
          Mermaid diagram error
        </p>
        <pre>{state.message}</pre>
        <pre>
          <code>{code}</code>
        </pre>
      </div>
    );
  }
  if (state.status === 'loading') {
    return (
      <div className="md-mermaid md-mermaid-loading" aria-busy="true">
        <Loader2 size={14} className="animate-spin" aria-hidden />
        Rendering diagram…
      </div>
    );
  }
  return <DiagramView svg={state.svg} />;
});

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 4;
const ZOOM_STEP = 1.25;

/**
 * Shows the SVG fitted to the reading column (never enlarged past its natural
 * size), with zoom controls: at a zoom level it is centred and scrolls when
 * wider than the column.
 */
function DiagramView({ svg }: { svg: string }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  // Fit by default, like GitHub and MarkText; zoom or 100% to read details.
  const [zoom, setZoom] = useState<number | 'fit'>('fit');

  useLayoutEffect(() => {
    const el = hostRef.current?.querySelector('svg');
    const box = el?.viewBox?.baseVal;
    if (!el || !box || !box.width || !box.height) return;
    el.removeAttribute('style');
    if (zoom === 'fit') {
      el.setAttribute('width', '100%');
      el.removeAttribute('height');
      el.style.maxWidth = `${box.width}px`;
    } else {
      el.setAttribute('width', String(Math.round(box.width * zoom)));
      el.setAttribute('height', String(Math.round(box.height * zoom)));
      el.style.maxWidth = 'none';
    }
  }, [svg, zoom]);

  const current = zoom === 'fit' ? 1 : zoom;
  const step = (factor: number) =>
    setZoom(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(current * factor * 100) / 100)));

  return (
    <div className="md-mermaid" data-testid="mermaid-diagram">
      <div className="md-mermaid-tools" role="toolbar" aria-label="Diagram zoom">
        <button type="button" onClick={() => step(1 / ZOOM_STEP)} disabled={current <= MIN_ZOOM} title="Zoom out" aria-label="Zoom out">
          <ZoomOut size={12} strokeWidth={1.75} />
        </button>
        <button type="button" onClick={() => setZoom(1)} title="Actual size" className="md-mermaid-zoom-label">
          {zoom === 'fit' ? 'Fit' : `${Math.round(zoom * 100)}%`}
        </button>
        <button type="button" onClick={() => step(ZOOM_STEP)} disabled={current >= MAX_ZOOM} title="Zoom in" aria-label="Zoom in">
          <ZoomIn size={12} strokeWidth={1.75} />
        </button>
        <button
          type="button"
          onClick={() => setZoom(zoom === 'fit' ? 1 : 'fit')}
          title={zoom === 'fit' ? 'Actual size' : 'Fit to width'}
          aria-label={zoom === 'fit' ? 'Actual size' : 'Fit to width'}
          aria-pressed={zoom === 'fit'}
        >
          {zoom === 'fit' ? <Maximize2 size={12} strokeWidth={1.75} /> : <Minimize2 size={12} strokeWidth={1.75} />}
        </button>
      </div>
      <div ref={hostRef} className="md-mermaid-canvas" dangerouslySetInnerHTML={{ __html: svg }} />
    </div>
  );
}
