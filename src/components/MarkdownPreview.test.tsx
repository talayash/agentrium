import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

const invoke = vi.fn();
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...a: unknown[]) => invoke(...a) }));

import { MarkdownPreview } from './MarkdownPreview';
import { useAppStore } from '../store/appStore';

const DOC = 'C:\\repo\\docs\\guide.md';

beforeEach(() => {
  invoke.mockReset();
  invoke.mockResolvedValue(undefined);
});
afterEach(() => cleanup()); // globals: false, so testing-library's auto-cleanup does not fire

describe('MarkdownPreview', () => {
  it('renders GFM: headings with anchors, tables, task lists', () => {
    const md = [
      '# Guide',
      '',
      '## Usage',
      '## Usage',
      '',
      '| a | b |',
      '|---|---|',
      '| 1 | 2 |',
      '',
      '- [x] done',
      '- [ ] todo',
      '',
      '~~old~~ `code`',
    ].join('\n');
    const { container } = render(<MarkdownPreview path={DOC} content={md} />);
    expect(screen.getByRole('heading', { level: 1, name: 'Guide' }).id).toBe('guide');
    const usages = screen.getAllByRole('heading', { level: 2, name: 'Usage' });
    expect(usages.map((h) => h.id)).toEqual(['usage', 'usage-1']);
    expect(container.querySelector('table td')?.textContent).toBe('1');
    expect(container.querySelectorAll('input[type="checkbox"]')).toHaveLength(2);
    expect(container.querySelector('del')?.textContent).toBe('old');
    expect(container.querySelector('code')?.textContent).toBe('code');
  });

  it('never renders raw HTML from the document', () => {
    const { container } = render(
      <MarkdownPreview path={DOC} content={'<img src=x onerror="alert(1)">\n\n<script>alert(1)</script>\n\nok'} />,
    );
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText('ok')).toBeTruthy();
  });

  it('shows remote images as a labelled placeholder', () => {
    const { container } = render(<MarkdownPreview path={DOC} content={'![Architecture](https://example.com/a.png)'} />);
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText('Architecture')).toBeTruthy();
  });

  it('opens http(s) links through open_external_url', () => {
    render(<MarkdownPreview path={DOC} content={'[site](https://example.com)'} />);
    fireEvent.click(screen.getByText('site'));
    expect(invoke).toHaveBeenCalledWith('open_external_url', { url: 'https://example.com' });
  });

  it('opens relative Markdown links in a preview tab', async () => {
    const openFileTab = vi.fn().mockResolvedValue(undefined);
    const setFileTabMode = vi.fn();
    useAppStore.setState({ openFileTab, setFileTabMode });
    render(<MarkdownPreview path={DOC} content={'[setup](../setup.md#install)'} />);
    fireEvent.click(screen.getByText('setup'));
    expect(openFileTab).toHaveBeenCalledWith('C:\\repo\\setup.md');
    await waitFor(() => expect(setFileTabMode).toHaveBeenCalledWith('C:\\repo\\setup.md', 'preview'));
    expect(invoke).not.toHaveBeenCalled();
  });

  it('scrolls to in-document anchors', () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    render(<MarkdownPreview path={DOC} content={'[jump](#details)\n\n## Details'} />);
    fireEvent.click(screen.getByText('jump'));
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('says so when the file is empty', () => {
    render(<MarkdownPreview path={DOC} content={'  \n'} />);
    expect(screen.getByText('This file is empty.')).toBeTruthy();
  });
});

describe('MarkdownPreview heading ids and raw-HTML anchors', () => {
  it('uses a Pandoc {#id} as the heading id and removes it from the title', () => {
    render(<MarkdownPreview path={DOC} content={'## 1.2 Les trois canaux {#channels}\n\n### Autre {#cycle .unnumbered}\n\n## Sans id'} />);
    const h = screen.getByRole('heading', { level: 2, name: '1.2 Les trois canaux' });
    expect(h.id).toBe('channels');
    expect(screen.getByRole('heading', { level: 3, name: 'Autre' }).id).toBe('cycle');
    expect(screen.getByRole('heading', { level: 2, name: 'Sans id' }).id).toBe('sans-id');
  });

  it('scrolls to ids written in raw HTML (prefixed user-content-)', () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    const { container } = render(<MarkdownPreview path={DOC} content={'[go](#target)\n\n<div id="target">here</div>'} />);
    expect(container.querySelector('#user-content-target')?.textContent).toBe('here');
    fireEvent.click(screen.getByText('go'));
    expect(scroll).toHaveBeenCalledTimes(1);
  });
});

describe('MarkdownPreview GitHub alerts', () => {
  it('turns > [!KIND] blockquotes into titled alerts and removes the marker', () => {
    const md = ['> [!NOTE]', '> Useful information.', '', '> [!tip] Inline text after the marker', '', '> [!WARNING]', '>', '> Second paragraph only.', '', '> Plain quote [!NOTE] not at start'].join('\n');
    const { container } = render(<MarkdownPreview path={DOC} content={md} />);
    const alerts = [...container.querySelectorAll('.md-alert')];
    expect(alerts.map((a) => a.className)).toEqual(['md-alert md-alert-note', 'md-alert md-alert-tip', 'md-alert md-alert-warning']);
    expect(alerts.map((a) => a.querySelector('.md-alert-title')?.textContent)).toEqual(['Note', 'Tip', 'Warning']);
    expect(alerts[0].textContent).toContain('Useful information.');
    expect(alerts[1].textContent).toContain('Inline text after the marker');
    expect(alerts[2].querySelectorAll('p')).toHaveLength(2); // title + the one paragraph
    for (const a of alerts) expect(a.textContent).not.toMatch(/\[!/);
    expect(container.querySelector('blockquote')?.textContent).toContain('Plain quote [!NOTE] not at start');
    expect(alerts[0].querySelector('.md-alert-title svg')).not.toBeNull();
  });
});

describe('MarkdownPreview raw-HTML label blocks and front matter', () => {
  it('puts a <b> label on its own line and lays a group of labelled divs out as cards', () => {
    const md = [
      '<div class="keyfacts">',
      '<div class="kf"><b>IEC 62264-5</b><span>transactions B2M</span></div>',
      '<div class="kf"><b>OData v4</b><span>lecture seule</span></div>',
      '</div>',
      '',
      '<div class="notice">Texte <b>gras</b> au milieu.</div>',
      '',
      '<ol class="pipeline">',
      '<li><b>Débit</b><span>fenêtre glissante</span><em>429</em></li>',
      '</ol>',
    ].join('\n');
    const { container } = render(<MarkdownPreview path={DOC} content={md} />);
    const cards = container.querySelector('.md-cards');
    expect(cards?.children).toHaveLength(2);
    expect([...container.querySelectorAll('.md-label')].map((b) => b.textContent)).toEqual(['IEC 62264-5', 'OData v4', 'Débit']);
    expect(cards?.children[0].textContent).toBe('IEC 62264-5 transactions B2M');
    expect(container.querySelector('li')?.textContent).toBe('Débit fenêtre glissante 429');
    // a <b> inside running text is not a label
    expect(screen.getByText('gras').className).toBe('');
  });

  it('does not render YAML front matter', () => {
    const { container } = render(<MarkdownPreview path={DOC} content={'---\ntitle: Raccorder\nsubtitle: Guide\n---\n\n# Corps'} />);
    expect(container.textContent).not.toContain('title:');
    expect(container.querySelector('hr')).toBeNull();
    expect(screen.getByRole('heading', { level: 1, name: 'Corps' })).toBeTruthy();
  });
});
