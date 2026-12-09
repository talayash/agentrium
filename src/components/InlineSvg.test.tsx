import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('mermaid', () => ({ default: { initialize: vi.fn(), parse: vi.fn(), render: vi.fn() } }));

import { sanitizeInlineSvg } from './InlineSvg';
import { MarkdownPreview } from './MarkdownPreview';

afterEach(() => cleanup()); // globals: false, so testing-library's auto-cleanup does not fire

function parse(html: string): HTMLElement {
  const host = document.createElement('div');
  host.innerHTML = html;
  return host;
}

describe('sanitizeInlineSvg', () => {
  it('keeps drawing elements, text and figure captions', () => {
    const out = parse(sanitizeInlineSvg('<figure><svg viewBox="0 0 680 372"><rect x="1" width="5" height="5" fill="#EEF7FB"/><text class="bt">Hi</text></svg><figcaption>Cap</figcaption></figure>', 'p'));
    expect(out.querySelector('svg rect')?.getAttribute('fill')).toBe('#EEF7FB');
    expect(out.querySelector('svg text')?.textContent).toBe('Hi');
    expect(out.querySelector('figcaption')?.textContent).toBe('Cap');
    // authored size from the viewBox
    expect(out.querySelector('svg')?.getAttribute('width')).toBe('680');
    expect(out.querySelector('svg')?.getAttribute('height')).toBe('372');
  });

  it('removes scripts, handlers, style sheets, foreign objects, links and external refs', () => {
    const out = parse(sanitizeInlineSvg(
      '<svg onload="alert(1)"><script>alert(2)</script><style>body{display:none}</style>' +
        '<foreignObject><div>x</div></foreignObject><a href="https://evil.example"><text>link</text></a>' +
        '<use href="https://evil.example/s.svg#x"/><image href="https://evil.example/i.png"/></svg>',
      'p',
    ));
    const svg = out.querySelector('svg')!;
    expect(svg.getAttribute('onload')).toBeNull();
    expect(out.querySelector('script, style, foreignObject, a, image')).toBeNull();
    expect(out.querySelector('use')?.getAttribute('href')).toBeNull();
    expect(out.querySelector('text')?.textContent).toBe('link'); // link text kept, link gone
  });

  it('prefixes ids and rewrites references so diagrams do not share markers', () => {
    const src = '<svg><defs><marker id="ah"><path d="M0 0"/></marker></defs><line marker-end="url(#ah)"/><use href="#ah"/></svg>';
    const a = parse(sanitizeInlineSvg(src, 'one'));
    const b = parse(sanitizeInlineSvg(src, 'two'));
    expect(a.querySelector('marker')?.id).toBe('one-ah');
    expect(a.querySelector('line')?.getAttribute('marker-end')).toBe('url(#one-ah)');
    expect(a.querySelector('use')?.getAttribute('href')).toBe('#one-ah');
    expect(b.querySelector('marker')?.id).toBe('two-ah');
  });
});

describe('MarkdownPreview with inline SVG', () => {
  it('renders a figure split by blank lines as one sanitized diagram', () => {
    const md = ['Intro', '', '<figure class="diagram">', '<svg viewBox="0 0 10 10" onclick="x()">', '  <rect width="5" height="5"/>', '', '  <text>Niveau 4</text>', '</svg>', '<figcaption>La légende</figcaption>', '</figure>', '', 'Outro'].join('\n');
    const { container } = render(<MarkdownPreview path={'C:\\repo\\a.md'} content={md} />);
    const figure = screen.getByTestId('inline-svg');
    expect(figure.querySelector('svg rect')).not.toBeNull();
    expect(figure.querySelector('svg')?.getAttribute('onclick')).toBeNull();
    expect(figure.querySelector('figcaption')?.textContent).toBe('La légende');
    expect(screen.getByText('Intro')).toBeTruthy();
    expect(screen.getByText('Outro')).toBeTruthy();
    expect(container.querySelector('pre')).toBeNull();
  });

  it('renders other raw HTML through the GitHub allow-list', () => {
    const md = '<div class="principles" style="color:red" onclick="x()"><b>Bold</b> and <em>em</em><iframe src="https://e.x"></iframe><script>alert(1)</script></div>\n\nok';
    const { container } = render(<MarkdownPreview path={'C:\\repo\\a.md'} content={md} />);
    const b = container.querySelector('article b');
    expect(b?.textContent).toBe('Bold');
    expect(container.querySelector('article em')?.textContent).toBe('em');
    const div = b?.closest('div');
    expect(div?.getAttribute('style')).toBeNull();
    expect(div?.getAttribute('onclick')).toBeNull();
    expect(container.querySelector('iframe, script')).toBeNull();
    expect(screen.queryByTestId('inline-svg')).toBeNull();
  });
});
