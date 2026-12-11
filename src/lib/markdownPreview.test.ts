import { describe, expect, it } from 'vitest';
import { createSlugger, extractInlineSvgs, INLINE_SVG_LANG, isMarkdownPath, resolveMarkdownLink } from './markdownPreview';

describe('isMarkdownPath', () => {
  it('matches Markdown extensions case-insensitively', () => {
    expect(isMarkdownPath('C:\\repo\\README.md')).toBe(true);
    expect(isMarkdownPath('/repo/docs/Guide.MARKDOWN')).toBe(true);
    expect(isMarkdownPath('/repo/page.mdx')).toBe(true);
  });

  it('rejects other files', () => {
    expect(isMarkdownPath('/repo/main.rs')).toBe(false);
    expect(isMarkdownPath('/repo/md')).toBe(false);
    expect(isMarkdownPath('/repo/notes.md.bak')).toBe(false);
  });
});

describe('createSlugger', () => {
  it('builds GitHub-style anchors', () => {
    const slug = createSlugger();
    expect(slug('Getting Started')).toBe('getting-started');
    expect(slug('API: v2 (beta)!')).toBe('api-v2-beta');
    expect(slug('Mise à jour')).toBe('mise-à-jour');
    expect(slug('snake_case-and-dash')).toBe('snake_case-and-dash');
  });

  it('suffixes repeated headings', () => {
    const slug = createSlugger();
    expect(slug('Usage')).toBe('usage');
    expect(slug('Usage')).toBe('usage-1');
    expect(slug('Usage')).toBe('usage-2');
  });
});

describe('resolveMarkdownLink', () => {
  const win = 'C:\\repo\\docs\\guide.md';
  const posix = '/home/u/repo/docs/guide.md';

  it('treats http(s) as external', () => {
    expect(resolveMarkdownLink('https://example.com/a?b#c', win)).toEqual({ kind: 'external', url: 'https://example.com/a?b#c' });
    expect(resolveMarkdownLink('HTTP://example.com', win)).toEqual({ kind: 'external', url: 'HTTP://example.com' });
  });

  it('treats #fragment as an in-document anchor', () => {
    expect(resolveMarkdownLink('#getting-started', win)).toEqual({ kind: 'anchor', id: 'getting-started' });
    expect(resolveMarkdownLink('#mise-%C3%A0-jour', win)).toEqual({ kind: 'anchor', id: 'mise-à-jour' });
  });

  it('resolves relative paths against the document folder (Windows)', () => {
    expect(resolveMarkdownLink('setup.md', win)).toEqual({ kind: 'file', path: 'C:\\repo\\docs\\setup.md' });
    expect(resolveMarkdownLink('./api/ref.md#auth', win)).toEqual({ kind: 'file', path: 'C:\\repo\\docs\\api\\ref.md' });
    expect(resolveMarkdownLink('../README.md', win)).toEqual({ kind: 'file', path: 'C:\\repo\\README.md' });
    expect(resolveMarkdownLink('My%20Notes.md', win)).toEqual({ kind: 'file', path: 'C:\\repo\\docs\\My Notes.md' });
  });

  it('resolves relative paths against the document folder (POSIX)', () => {
    expect(resolveMarkdownLink('../src/main.ts', posix)).toEqual({ kind: 'file', path: '/home/u/repo/src/main.ts' });
    expect(resolveMarkdownLink('a/b.md?plain=1', posix)).toEqual({ kind: 'file', path: '/home/u/repo/docs/a/b.md' });
  });

  it('accepts absolute Windows paths', () => {
    expect(resolveMarkdownLink('D:/other/file.md', win)).toEqual({ kind: 'file', path: 'D:/other/file.md' });
  });

  it('refuses links it cannot honour', () => {
    expect(resolveMarkdownLink(undefined, win)).toEqual({ kind: 'unsupported' });
    expect(resolveMarkdownLink('', win)).toEqual({ kind: 'unsupported' });
    expect(resolveMarkdownLink('mailto:a@b.c', win)).toEqual({ kind: 'unsupported' });
    expect(resolveMarkdownLink('javascript:alert(1)', win)).toEqual({ kind: 'unsupported' });
    expect(resolveMarkdownLink('file:///etc/passwd', posix)).toEqual({ kind: 'unsupported' });
    expect(resolveMarkdownLink('/docs/root-relative.md', win)).toEqual({ kind: 'unsupported' });
    expect(resolveMarkdownLink('../../../../../x.md', posix)).toEqual({ kind: 'unsupported' });
    expect(resolveMarkdownLink('?only-query', win)).toEqual({ kind: 'unsupported' });
  });
});

describe('extractInlineSvgs', () => {
  const placeholder = (i: number) => ['', '```' + INLINE_SVG_LANG, String(i), '```', ''].join('\n');

  it('lifts a figure with an svg (blank lines inside included) out of the markdown', () => {
    const md = ['# T', '', '<figure class="diagram">', '<svg viewBox="0 0 10 10">', '  <rect width="5" height="5"/>', '', '  <text>x</text>', '</svg>', '<figcaption>Cap</figcaption>', '</figure>', '', 'after'].join('\r\n');
    const { markdown, svgs } = extractInlineSvgs(md);
    expect(svgs).toHaveLength(1);
    expect(svgs[0].startsWith('<figure class="diagram">')).toBe(true);
    expect(svgs[0]).toContain('<figcaption>Cap</figcaption>');
    expect(markdown).toBe(['# T', '', placeholder(0), '', 'after'].join('\n'));
  });

  it('lifts a bare svg block and numbers several blocks in order', () => {
    const md = '<svg><circle r="1"/></svg>\n\ntext\n\n<svg viewBox="0 0 1 1">\n\n</svg>';
    const { markdown, svgs } = extractInlineSvgs(md);
    expect(svgs).toEqual(['<svg><circle r="1"/></svg>', '<svg viewBox="0 0 1 1">\n\n</svg>']);
    expect(markdown).toContain(INLINE_SVG_LANG + '\n0\n');
    expect(markdown).toContain(INLINE_SVG_LANG + '\n1\n');
  });

  it('leaves svg inside code fences, figures without svg and unterminated blocks alone', () => {
    const md = ['```html', '<svg></svg>', '```', '', '~~~~', '<figure><svg></svg></figure>', '~~~~', '', '<figure><img src="a.png"></figure>', '', '<svg>', 'never closed'].join('\n');
    const { markdown, svgs } = extractInlineSvgs(md);
    expect(svgs).toEqual([]);
    expect(markdown).toBe(md);
  });

  it('does not take a closing tag past a code fence, but finds a later block', () => {
    const md = ['<svg>', '```', '</svg>', '```', '', '<svg>', '<rect/>', '</svg>'].join('\n');
    const { markdown, svgs } = extractInlineSvgs(md);
    expect(svgs).toEqual(['<svg>\n<rect/>\n</svg>']);
    expect(markdown.startsWith('<svg>\n```\n</svg>\n```\n')).toBe(true);
  });

  it('closes a block whose closing tag is on its opening line', () => {
    expect(extractInlineSvgs('<figure><svg></svg></figure>').svgs).toEqual(['<figure><svg></svg></figure>']);
  });

  it('stays linear on many unterminated blocks (a crafted file must not freeze the preview)', () => {
    const md = Array.from({ length: 40_000 }, () => '<svg>').join('\n');
    const t = performance.now();
    const { markdown, svgs } = extractInlineSvgs(md);
    expect(performance.now() - t).toBeLessThan(1000); // quadratic scan took ~13 s here
    expect(svgs).toEqual([]);
    expect(markdown).toBe(md);
  });
});
