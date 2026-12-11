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

/** Fence language of the placeholder that stands in for an extracted SVG block. */
export const INLINE_SVG_LANG = 'agentrium-inline-svg';

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const SVG_CLOSE_RE = /<\/svg>/i;
const FIGURE_CLOSE_RE = /<\/figure>/i;

/**
 * Pulls hand-written `<svg>…</svg>` blocks (alone, or inside a
 * `<figure>…</figure>` with an optional `<figcaption>`) out of the Markdown
 * before it is parsed. CommonMark ends an HTML block at the first blank line,
 * so such SVGs would otherwise be torn apart; the preview renders raw HTML
 * nowhere else. Each block is replaced by a fenced placeholder holding its
 * index into `svgs`. Blocks inside code fences and unterminated blocks are
 * left untouched.
 */
export function extractInlineSvgs(markdown: string): { markdown: string; svgs: string[] } {
  const lines = markdown.split(/\r?\n/);
  const out: string[] = [];
  const svgs: string[] = [];
  let fence: string | null = null;

  // closeAfter(re)[j]: index of the first line at or after j that holds the
  // closing tag, -1 when a code fence (or the end) comes first. Built once,
  // backwards, so a file full of unterminated `<svg>` lines costs O(n), not
  // a scan to the end per opening line.
  const closeAfterCache = new Map<RegExp, Int32Array>();
  const closeAfter = (re: RegExp): Int32Array => {
    let next = closeAfterCache.get(re);
    if (!next) {
      next = new Int32Array(lines.length + 1).fill(-1);
      for (let j = lines.length - 1; j >= 0; j--) {
        next[j] = FENCE_RE.test(lines[j]) ? -1 : re.test(lines[j]) ? j : next[j + 1];
      }
      closeAfterCache.set(re, next);
    }
    return next;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const f = FENCE_RE.exec(line);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && line.trim() === f[1]) fence = null;
      out.push(line);
      continue;
    }
    if (f) {
      fence = f[1];
      out.push(line);
      continue;
    }

    const head = line.trimStart();
    const isFigure = /^<figure\b/i.test(head);
    if (isFigure || /^<svg\b/i.test(head)) {
      const close = isFigure ? FIGURE_CLOSE_RE : SVG_CLOSE_RE;
      // The opening line itself may close the block; after it, a fence ends the search.
      const end = close.test(line) ? i : closeAfter(close)[i + 1];
      const block = end >= 0 ? lines.slice(i, end + 1).join('\n') : '';
      if (end >= 0 && /<svg\b/i.test(block) && /<\/svg>/i.test(block)) {
        out.push('', '```' + INLINE_SVG_LANG, String(svgs.length), '```', '');
        svgs.push(block.trim());
        i = end;
        continue;
      }
    }
    out.push(line);
  }
  return { markdown: out.join('\n'), svgs };
}
