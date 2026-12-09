import { isValidElement, useRef, type ComponentPropsWithoutRef, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { invoke } from '@tauri-apps/api/core';
import { ImageOff } from 'lucide-react';
import { useAppStore } from '../store/appStore';
import { toast } from '../store/toastStore';
import { reportInvokeFailure } from '../lib/errorReporter';
import { createSlugger, isMarkdownPath, resolveMarkdownLink } from '../lib/markdownPreview';

interface MarkdownPreviewProps {
  /** Absolute path of the document, used to resolve relative links. */
  path: string;
  content: string;
}

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return '';
}

type HeadingTag = 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';

/**
 * Read-only rendering of a Markdown tab (GFM: tables, task lists, strikethrough,
 * autolinks). Raw HTML in the document is never rendered (react-markdown drops
 * it without rehype-raw), and the app CSP only allows local/data images, so
 * remote images show as a labelled placeholder instead of a broken icon.
 */
export function MarkdownPreview({ path, content }: MarkdownPreviewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  // New slugger every render: heading ids must restart from zero each time.
  const slug = createSlugger();

  const heading = (Tag: HeadingTag) =>
    function Heading({ children, node: _node, ...rest }: ComponentPropsWithoutRef<HeadingTag> & { node?: unknown }) {
      return <Tag id={slug(textOf(children))} {...rest}>{children}</Tag>;
    };

  const scrollToAnchor = (id: string) => {
    const root = containerRef.current;
    if (!root) return;
    const withId = Array.from(root.querySelectorAll<HTMLElement>('[id]'));
    const el = withId.find((e) => e.id === id) ?? withId.find((e) => e.id === id.toLowerCase());
    el?.scrollIntoView({ block: 'start' });
  };

  const openLink = (href: string | undefined) => {
    const target = resolveMarkdownLink(href, path);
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

  const components: Components = {
    h1: heading('h1'),
    h2: heading('h2'),
    h3: heading('h3'),
    h4: heading('h4'),
    h5: heading('h5'),
    h6: heading('h6'),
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
    table({ children, node: _node, ...rest }) {
      return (
        <div className="md-table-wrap">
          <table {...rest}>{children}</table>
        </div>
      );
    },
  };

  return (
    <div ref={containerRef} className="h-full overflow-y-auto" data-testid="markdown-preview">
      {content.trim() === '' ? (
        <p className="p-6 text-text-tertiary text-[12px]">This file is empty.</p>
      ) : (
        <article className="md-preview">
          <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
            {content}
          </ReactMarkdown>
        </article>
      )}
    </div>
  );
}
