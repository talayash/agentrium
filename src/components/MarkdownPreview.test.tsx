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
