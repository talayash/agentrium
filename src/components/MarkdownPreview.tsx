import { useMemo, useRef } from 'react';
import ReactMarkdown, { type Components, type Options } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import { invoke } from '@tauri-apps/api/core';
import { ImageOff } from 'lucide-react';
import type { Element as HastElement, Root as HastRoot, RootContent as HastNode } from 'hast';
import { useAppStore } from '../store/appStore';
import { toast } from '../store/toastStore';
import { reportInvokeFailure } from '../lib/errorReporter';
import { createSlugger, extractInlineSvgs, INLINE_SVG_LANG, isMarkdownPath, resolveMarkdownLink } from '../lib/markdownPreview';
import { MermaidDiagram } from './MermaidDiagram';
import { InlineSvg } from './InlineSvg';

interface MarkdownPreviewProps {
  /** Absolute path of the document, used to resolve relative links. */
  path: string;
  content: string;
}

function hastText(node: HastNode | HastRoot): string {
  if (node.type === 'text') return node.value;
  return 'children' in node ? node.children.map(hastText).join('') : '';
}

// Pandoc / kramdown explicit heading id: "## Title {#my-id}" (optionally with
// classes or attributes after the id, e.g. "{#my-id .unnumbered}").
const EXPLICIT_ID_RE = /\s*\{#([^\s}]+)[^}]*\}\s*$/;

/** Strips a trailing `{#id}` from the heading's last text node; returns the id. */
function takeExplicitId(heading: HastElement): string | null {
  for (let i = heading.children.length - 1; i >= 0; i--) {
    const child = heading.children[i];
    if (child.type !== 'text') return null;
    if (!child.value.trim()) continue;
    const m = EXPLICIT_ID_RE.exec(child.value);
    if (!m) return null;
    child.value = child.value.slice(0, m.index);
    return m[1];
  }
  return null;
}

/**
 * Rehype plugin: ids on h1-h6, assigned once per parse so they never depend on
 * how often (or how many times, in StrictMode) React renders. An explicit
 * `{#id}` wins and is removed from the title; otherwise GitHub-style slugs.
 * Runs after sanitizing, so these ids are not given the `user-content-` prefix.
 */
function rehypeHeadingIds() {
  return (tree: HastRoot) => {
    const slug = createSlugger();
    const walk = (node: HastRoot | HastNode) => {
      if (node.type === 'element' && /^h[1-6]$/.test(node.tagName)) {
        const explicit = takeExplicitId(node);
        node.properties = { ...node.properties, id: explicit ?? slug(hastText(node)) };
        return;
      }
      if ('children' in node) node.children.forEach(walk);
    };
    walk(tree);
  };
}

/**
 * Raw HTML is parsed (rehype-raw) and then cut down to GitHub's allow-list
 * (rehype-sanitize): structure and inline formatting survive; scripts, styles,
 * event handlers, iframes and forms do not. Ids written in the HTML get
 * GitHub's `user-content-` prefix so they cannot clobber globals of the page.
 * Order matters: sanitize must run after raw, heading ids after sanitize.
 */
const REHYPE_PLUGINS: Options['rehypePlugins'] = [rehypeRaw, [rehypeSanitize, defaultSchema], rehypeHeadingIds];
const CLOBBER_PREFIX = 'user-content-';

/** Source of a fenced block in `lang` (`pre > code.language-<lang>`), else null. */
function fencedSource(pre: HastElement | undefined, lang: string): string | null {
  const code = pre?.children.find((c): c is HastElement => c.type === 'element' && c.tagName === 'code');
  const cls = code?.properties?.className;
  if (!code || !Array.isArray(cls) || !cls.includes(`language-${lang}`)) return null;
  return hastText(code).replace(/\n$/, '');
}

const REMARK_PLUGINS = [remarkGfm];

/**
 * Read-only rendering of a Markdown tab (GFM: tables, task lists, strikethrough,
 * autolinks, ```mermaid diagrams, hand-written SVG). Raw HTML is rendered only
 * after sanitizing (see REHYPE_PLUGINS), and the app CSP only allows
 * local/data images, so remote images show as a labelled placeholder.
 *
 * The override components are created once: a new function identity on every
 * render would make React remount them (and restart every Mermaid render)
 * whenever the parent re-renders, which it does constantly while terminals
 * stream output.
 */
export function MarkdownPreview({ path, content }: MarkdownPreviewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const pathRef = useRef(path);
  pathRef.current = path;
  const svgsRef = useRef<string[]>([]);

  const components = useMemo<Components>(() => {
    const scrollToAnchor = (id: string) => {
      const root = containerRef.current;
      if (!root) return;
      const withId = Array.from(root.querySelectorAll<HTMLElement>('[id]'));
      const candidates = [id, id.toLowerCase(), CLOBBER_PREFIX + id];
      const el = candidates.map((c) => withId.find((e) => e.id === c)).find(Boolean);
      el?.scrollIntoView({ block: 'start' });
    };

    const openLink = (href: string | undefined) => {
      const target = resolveMarkdownLink(href, pathRef.current);
      switch (target.kind) {
        case 'anchor':
          scrollToAnchor(target.id);
          return;
        case 'external':
          invoke('open_external_url', { url: target.url }).catch((err) => {
            toast.error('Could not open link', typeof err === 'string' ? err : 'Unknown error');
            reportInvokeFailure('open_external_url', err);
          });
          return;
        case 'file': {
          const { openFileTab, setFileTabMode } = useAppStore.getState();
          void openFileTab(target.path).then(() => {
            // Following a link between docs keeps the reading view.
            if (isMarkdownPath(target.path)) setFileTabMode(target.path, 'preview');
          });
          return;
        }
        case 'unsupported':
          toast.info('Link not supported in preview', href ?? '');
      }
    };

    return {
      a({ href, children, node: _node, ...rest }) {
        return (
          <a
            {...rest}
            href={href}
            title={href}
            onClick={(e) => {
              e.preventDefault();
              openLink(href);
            }}
          >
            {children}
          </a>
        );
      },
      img({ src, alt }) {
        const source = typeof src === 'string' ? src : '';
        if (source.startsWith('data:image/')) return <img src={source} alt={alt ?? ''} />;
        return (
          <span className="md-image-placeholder" title={source}>
            <ImageOff size={12} strokeWidth={1.75} aria-hidden />
            {alt || 'image'}
          </span>
        );
      },
      pre({ children, node, ...rest }) {
        const mermaid = fencedSource(node, 'mermaid');
        if (mermaid !== null) return <MermaidDiagram code={mermaid} />;
        const svgIndex = fencedSource(node, INLINE_SVG_LANG);
        if (svgIndex !== null) {
          const source = svgsRef.current[Number(svgIndex)];
          if (source !== undefined) return <InlineSvg source={source} />;
        }
        return <pre {...rest}>{children}</pre>;
      },
      table({ children, node: _node, ...rest }) {
        return (
          <div className="md-table-wrap">
            <table {...rest}>{children}</table>
          </div>
        );
      },
    };
  }, []);

  // Re-parse only when the text changes, not on every parent render.
  const rendered = useMemo(() => {
    // Hand-written <svg> blocks are lifted out first (see extractInlineSvgs).
    const { markdown, svgs } = extractInlineSvgs(content);
    svgsRef.current = svgs;
    return (
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} rehypePlugins={REHYPE_PLUGINS} components={components}>
        {markdown}
      </ReactMarkdown>
    );
  }, [content, components]);

  return (
    <div ref={containerRef} className="h-full overflow-y-auto" data-testid="markdown-preview">
      {content.trim() === '' ? (
        <p className="p-6 text-text-tertiary text-[12px]">This file is empty.</p>
      ) : (
        <article className="md-preview">{rendered}</article>
      )}
    </div>
  );
}
