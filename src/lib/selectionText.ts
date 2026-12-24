import type { Terminal } from '@xterm/xterm';

// Remembers the text of a terminal selection at the moment it was made.
//
// xterm stores a selection as buffer coordinates and `getSelection()` reads
// whatever is in those cells now. Agents repaint their UI in place, so by the
// time the user presses Ctrl+C the highlighted cells can hold something else,
// typically the box rule around the prompt: they copied a sentence and pasted
// a row of "─────".

export interface SelectionTextTracker {
  /** The text as it was when selected, or '' when nothing is selected. */
  get(): string;
  dispose(): void;
}

export function trackSelectionText(terminal: Terminal, container: HTMLElement): SelectionTextTracker {
  let text: string | null = null;
  let dragging = false;

  const capture = () => {
    text = terminal.hasSelection() ? terminal.getSelection() : null;
  };
  const subscription = terminal.onSelectionChange(capture);

  // xterm stays silent when a drag lands on the same coordinates as the
  // previous selection, although the text under them may be new. So a left
  // press forgets the old text and the release captures again.
  const onMouseDown = (e: MouseEvent) => {
    if (e.button !== 0) return;
    dragging = true;
    text = null;
  };
  const onMouseUp = (e: MouseEvent) => {
    if (e.button !== 0 || !dragging) return;
    dragging = false;
    capture();
  };
  container.addEventListener('mousedown', onMouseDown, true);
  // On document: a drag can end outside the terminal.
  document.addEventListener('mouseup', onMouseUp, true);

  return {
    get: () => (terminal.hasSelection() ? text ?? terminal.getSelection() : ''),
    dispose() {
      subscription.dispose();
      container.removeEventListener('mousedown', onMouseDown, true);
      document.removeEventListener('mouseup', onMouseUp, true);
    },
  };
}
