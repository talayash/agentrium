import { invoke } from '@tauri-apps/api/core';

const MESSAGE_MAX = 2048;
const STACK_MAX = 8192;

// Well-known browser noise that the global error handler picks up but doesn't
// reflect a real bug. Match before sending so we don't pollute telemetry.
const NOISE_PATTERNS: readonly RegExp[] = [
  // Benign ResizeObserver warning fired when callbacks complete out of sync.
  /^ResizeObserver loop (?:completed with undelivered notifications|limit exceeded)\.?$/i,
  // xterm 5.5.0 Viewport schedules syncScrollArea via setTimeout and rAF in
  // its constructor and cancels neither on dispose. syncScrollArea reads
  // `this._renderer.value.dimensions`, and `.value` is undefined once the
  // render service is disposed - so a terminal created and torn down inside a
  // single frame (a grid re-layout) lands a callback on a dead service. The
  // terminal is already gone, so nothing is broken. Upstream race; revisit if
  // xterm ever guards those callbacks. Second form is WebKit's wording (macOS).
  /Cannot read properties of undefined \(reading 'dimensions'\)/,
  /undefined is not an object \(evaluating '[\w.]*\.dimensions'\)/,
  // @xterm/addon-webgl 0.18 `_updateModel` reads `buffer.lines.get(row +
  // ydisp).loadCell(...)` with no bounds check. When the buffer shrinks
  // (resize, clear, alt-screen switch) between a render being scheduled and
  // drawn, that row no longer exists and the frame throws; the next frame
  // draws the new buffer correctly. Upstream race, nothing for us to fix.
  /Cannot read properties of undefined \(reading 'loadCell'\)/,
  /undefined is not an object \(evaluating '[\w.()+]*\.loadCell'\)/,
];

/**
 * Monaco (VS Code core) rejects cancelled internal promises with a
 * CancellationError whose name and message are both "Canceled" - e.g. the
 * WebKit clipboard workaround cancels its pending write on every click or
 * keydown. These surface as unhandled rejections but are benign by design;
 * VS Code itself ignores them in its global error handler.
 */
export function isCancellationError(reason: unknown): boolean {
  return reason instanceof Error && reason.name === 'Canceled' && reason.message === 'Canceled';
}

export function reportError(kind: string, message: string, stack?: string): void {
  // Dev builds (vite dev server) are the developer's own machine; their stacks
  // point at localhost and only pollute the production error groups.
  if (import.meta.env.DEV) {
    return;
  }
  if (NOISE_PATTERNS.some((re) => re.test(message))) {
    return;
  }
  const m = clamp(scrub(message), MESSAGE_MAX);
  const s = stack ? clamp(scrub(stack), STACK_MAX) : null;
  invoke('report_error', { payload: { kind: kind ?? null, message: m, stack: s } }).catch(() => {
    // Swallow - never let the reporter break the app.
  });
}

function scrub(s: string): string {
  // Match the username portion of `C:\Users\<name>` and `file:///C:/Users/<name>`
  // up to (but not including) the next path separator, whitespace, or shell
  // metacharacter. The terminator stays in the output so the rest of the path /
  // surrounding text is preserved.
  return s
    .replace(/C:\\Users\\[^\\/\s'"<>|*?]+/g, 'C:\\Users\\<user>')
    .replace(/file:\/\/\/C:\/Users\/[^/\s'"<>|*?]+/g, 'file:///C:/Users/<user>');
}

function clamp(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) : s;
}

/**
 * Convenience wrapper for `.catch` handlers on user-action `invoke(...)` calls.
 * Normalizes the rejection value into a message + stack and forwards to
 * `reportError`. Background pollers should NOT use this - only user-visible
 * actions where a silent failure is a user-facing bug.
 */
export function reportInvokeFailure(kind: string, err: unknown): void {
  if (err instanceof Error) {
    reportError(kind, err.message, err.stack);
    return;
  }
  if (typeof err === 'string') {
    reportError(kind, err);
    return;
  }
  let message: string;
  try {
    message = JSON.stringify(err);
  } catch {
    message = String(err);
  }
  reportError(kind, message);
}
