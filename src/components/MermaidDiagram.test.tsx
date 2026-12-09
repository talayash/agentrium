import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';

const mermaid = vi.hoisted(() => ({
  initialize: vi.fn(),
  parse: vi.fn(),
  render: vi.fn(),
}));
vi.mock('mermaid', () => ({ default: mermaid }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { MermaidDiagram } from './MermaidDiagram';
import { MarkdownPreview } from './MarkdownPreview';
import { useAppStore } from '../store/appStore';

beforeEach(() => {
  mermaid.initialize.mockReset();
  mermaid.parse.mockReset().mockResolvedValue({ diagramType: 'flowchart' });
  mermaid.render.mockReset().mockImplementation(async (id: string) => ({ svg: `<svg id="${id}"><text>ok</text></svg>` }));
  useAppStore.setState({ themeMode: 'dark' });
});
afterEach(() => cleanup()); // globals: false, so testing-library's auto-cleanup does not fire

describe('MermaidDiagram', () => {
  it('renders the SVG in strict mode with the app theme', async () => {
    render(<MermaidDiagram code={'graph TD; A-->B'} />);
    const el = await screen.findByTestId('mermaid-diagram');
    expect(el.querySelector('svg')).not.toBeNull();
    expect(mermaid.initialize).toHaveBeenCalledWith(expect.objectContaining({ securityLevel: 'strict', theme: 'dark', startOnLoad: false, layout: 'dagre' }));
    expect(mermaid.render).toHaveBeenCalledWith(expect.stringMatching(/^agentrium-mermaid-\d+$/), 'graph TD; A-->B');
  });

  it('uses the light Mermaid theme in the light app theme', async () => {
    useAppStore.setState({ themeMode: 'light' });
    render(<MermaidDiagram code={'graph TD; A-->B'} />);
    await screen.findByTestId('mermaid-diagram');
    expect(mermaid.initialize).toHaveBeenCalledWith(expect.objectContaining({ theme: 'default' }));
  });

  it('starts fitted and offers actual size, zoom and fit-to-width', async () => {
    render(<MermaidDiagram code={'graph TD; A-->B'} />);
    await screen.findByTestId('mermaid-diagram');
    expect(screen.getByText('Fit')).toBeTruthy();
    fireEvent.click(screen.getByText('Fit'));
    expect(screen.getByText('100%')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Zoom in'));
    expect(screen.getByText('125%')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Fit to width'));
    expect(screen.getByText('Fit')).toBeTruthy();
  });

  it('shows the error and the source when the diagram does not parse', async () => {
    mermaid.parse.mockRejectedValue(new Error('Parse error on line 1'));
    render(<MermaidDiagram code={'graph ??'} />);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByText('Parse error on line 1')).toBeTruthy();
    expect(screen.getByText('graph ??')).toBeTruthy();
    expect(mermaid.render).not.toHaveBeenCalled();
  });
});

describe('MarkdownPreview with mermaid blocks', () => {
  it('does not restart Mermaid when the preview re-renders with the same content', async () => {
    const md = '# T\n\n```mermaid\ngraph TD; A-->B\n```';
    const { rerender } = render(<MarkdownPreview path={'C:\\repo\\a.md'} content={md} />);
    await screen.findByTestId('mermaid-diagram');
    for (let i = 0; i < 5; i++) rerender(<MarkdownPreview path={'C:\\repo\\a.md'} content={md} />);
    await screen.findByTestId('mermaid-diagram');
    expect(mermaid.render).toHaveBeenCalledTimes(1);
  });

  it('renders several diagrams one after another', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    mermaid.render.mockImplementation(async (id: string) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return { svg: `<svg id="${id}"></svg>` };
    });
    const md = ['```mermaid', 'graph TD; A-->B', '```', '', '```mermaid', 'graph TD; C-->D', '```', '', '```mermaid', 'graph TD; E-->F', '```'].join('\n');
    render(<MarkdownPreview path={'C:\\repo\\a.md'} content={md} />);
    await waitFor(() => expect(screen.getAllByTestId('mermaid-diagram')).toHaveLength(3));
    expect(maxInFlight).toBe(1);
  });

  it('renders ```mermaid fences as diagrams and keeps other code blocks', async () => {
    const md = '```mermaid\ngraph TD; A-->B\n```\n\n```ts\nconst x = 1;\n```';
    const { container } = render(<MarkdownPreview path={'C:\\repo\\a.md'} content={md} />);
    await waitFor(() => expect(screen.getByTestId('mermaid-diagram')).toBeTruthy());
    expect(mermaid.render).toHaveBeenCalledWith(expect.any(String), 'graph TD; A-->B');
    expect(container.querySelector('pre code')?.textContent).toBe('const x = 1;\n');
  });
});
