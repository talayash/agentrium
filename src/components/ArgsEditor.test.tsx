import { describe, it, expect, vi, afterEach } from 'vitest';
import { useState } from 'react';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(() => Promise.resolve()) }));

import { ArgsEditor } from './ArgsEditor';

afterEach(cleanup);
let latest: string[] = [];
function Harness({ initial = [], agent = 'claude' }: { initial?: string[]; agent?: 'claude' | 'codex' }) {
  const [args, setArgs] = useState<string[]>(initial);
  latest = args;
  return <ArgsEditor agent={agent} args={args} onChange={setArgs} textareaClassName="" />;
}
const area = () => screen.getByRole('textbox', { name: /Arguments/ }) as HTMLTextAreaElement;

describe('ArgsEditor', () => {
  it('keeps a typed newline instead of swallowing Enter', () => {
    render(<Harness />);
    fireEvent.change(area(), { target: { value: '--verbose\n' } });
    expect(area().value).toBe('--verbose\n');
    fireEvent.change(area(), { target: { value: '--verbose\n--name x' } });
    expect(latest).toEqual(['--verbose', '--name x']);
  });

  it('ticking a flag adds its line and unticking removes it', () => {
    render(<Harness />);
    const box = screen.getByLabelText('--effort') as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    expect(latest).toEqual(['--effort high']);
    expect(area().value).toBe('--effort high');
    fireEvent.click(box);
    expect(latest).toEqual([]);
  });

  it('shows typed lines as ticked and edits the value in place', () => {
    render(<Harness initial={['--verbose', '--permission-mode plan']} />);
    expect((screen.getByLabelText('--permission-mode') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText('Permission mode') as HTMLSelectElement).value).toBe('plan');
    fireEvent.change(screen.getByLabelText('Permission mode'), { target: { value: 'auto' } });
    expect(latest).toEqual(['--verbose', '--permission-mode auto']);
  });

  it('blocks ticking a flag whose value is empty', () => {
    render(<Harness />);
    fireEvent.change(screen.getByLabelText('Model name'), { target: { value: '' } });
    expect((screen.getByLabelText('--model') as HTMLInputElement).disabled).toBe(true);
  });

  it('shows no checklist for agents without quick args', () => {
    render(<Harness agent="codex" />);
    expect(screen.queryByText('Quick add')).toBeNull();
  });
});
