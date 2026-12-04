import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installWindowFrameSync } from './windowFrame';

const win = vi.hoisted(() => ({ isMaximized: vi.fn(), onResized: vi.fn() }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => win }));

const WINDOWS_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/131.0';
const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15';

const root = document.documentElement;
const flush = () => new Promise((r) => setTimeout(r, 0));
const setUserAgent = (ua: string) => vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua);

describe('installWindowFrameSync', () => {
  beforeEach(() => {
    win.isMaximized.mockResolvedValue(false);
    win.onResized.mockResolvedValue(vi.fn());
  });
  afterEach(() => {
    root.removeAttribute('data-platform');
    root.removeAttribute('data-maximized');
  });

  it('tags the root on Windows and reads the initial maximized state', async () => {
    setUserAgent(WINDOWS_UA);
    win.isMaximized.mockResolvedValue(true);
    installWindowFrameSync();
    await flush();
    expect(root.getAttribute('data-platform')).toBe('windows');
    expect(root.getAttribute('data-maximized')).toBe('true');
  });

  it('follows maximize and restore through resize events', async () => {
    setUserAgent(WINDOWS_UA);
    installWindowFrameSync();
    await flush();
    expect(root.getAttribute('data-maximized')).toBe('false');

    const onResize = win.onResized.mock.calls[0][0];
    win.isMaximized.mockResolvedValue(true);
    onResize();
    await flush();
    expect(root.getAttribute('data-maximized')).toBe('true');

    win.isMaximized.mockResolvedValue(false);
    onResize();
    await flush();
    expect(root.getAttribute('data-maximized')).toBe('false');
  });

  it('leaves the root untouched off Windows', async () => {
    setUserAgent(MAC_UA);
    installWindowFrameSync();
    await flush();
    expect(root.hasAttribute('data-platform')).toBe(false);
    expect(root.hasAttribute('data-maximized')).toBe(false);
    expect(win.isMaximized).not.toHaveBeenCalled();
    expect(win.onResized).not.toHaveBeenCalled();
  });

  it('keeps the default radius when the native APIs fail', async () => {
    setUserAgent(WINDOWS_UA);
    win.isMaximized.mockRejectedValue(new Error('unavailable'));
    win.onResized.mockRejectedValue(new Error('unavailable'));
    installWindowFrameSync();
    await flush();
    expect(root.getAttribute('data-platform')).toBe('windows');
    expect(root.hasAttribute('data-maximized')).toBe(false);
  });
});
