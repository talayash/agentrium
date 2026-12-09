import { describe, expect, it } from 'vitest';
import { createSlugger, isMarkdownPath, resolveMarkdownLink } from './markdownPreview';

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
