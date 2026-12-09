// Helpers for the rendered Markdown preview of an editor tab.

const MARKDOWN_EXT_RE = /\.(md|markdown|mdown|mkd|mdx)$/i;

export function isMarkdownPath(path: string): boolean {
  return MARKDOWN_EXT_RE.test(path);
}

/**
 * GitHub-style heading anchors: lowercase, punctuation dropped, spaces to
 * hyphens, and a `-1`, `-2`... suffix for repeats. One slugger per render so
 * `#section` links in the document match the ids we give its headings.
 */
export function createSlugger(): (text: string) => string {
  const seen = new Map<string, number>();
  return (text) => {
    const base = text
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '')
      .replace(/\s/g, '-');
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base}-${count}`;
  };
}

export type MarkdownLinkTarget =
  | { kind: 'external'; url: string }
  | { kind: 'anchor'; id: string }
  | { kind: 'file'; path: string }
  | { kind: 'unsupported' };

const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const DRIVE_RE = /^[a-z]:[\\/]/i;

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * What a click on `href` inside the preview of `docPath` should do. Relative
 * paths resolve against the document's folder, with the document's own
 * separator. Root-relative links (`/docs/x.md`) mean "repo root" on GitHub and
 * have no reliable meaning here, so they and every non-http scheme are refused.
 */
export function resolveMarkdownLink(href: string | undefined, docPath: string): MarkdownLinkTarget {
  const raw = (href ?? '').trim();
  if (!raw) return { kind: 'unsupported' };
  if (raw.startsWith('#')) return { kind: 'anchor', id: safeDecode(raw.slice(1)) };
  if (/^https?:\/\//i.test(raw)) return { kind: 'external', url: raw };
  if (SCHEME_RE.test(raw) && !DRIVE_RE.test(raw)) return { kind: 'unsupported' };

  const target = safeDecode(raw.split('#')[0].split('?')[0]);
  if (!target) return { kind: 'unsupported' };
  if (DRIVE_RE.test(target)) return { kind: 'file', path: target };
  if (target.startsWith('/') || target.startsWith('\\')) return { kind: 'unsupported' };

  const sep = docPath.includes('\\') ? '\\' : '/';
  const cut = Math.max(docPath.lastIndexOf('/'), docPath.lastIndexOf('\\'));
  if (cut < 0) return { kind: 'unsupported' };
  const parts = docPath.slice(0, cut).split(/[\\/]/);
  const root = parts.length > 0 && (parts[0] === '' || /^[a-z]:$/i.test(parts[0])) ? 1 : 0;
  for (const seg of target.split(/[\\/]/)) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (parts.length <= root) return { kind: 'unsupported' };
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return { kind: 'file', path: parts.join(sep) };
}
