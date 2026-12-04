import { getCurrentWindow } from '@tauri-apps/api/window';

/**
 * Keeps the CSS window corners in step with the OS window frame.
 *
 * On Windows 11 an undecorated window that keeps its DWM shadow is clipped by
 * DWM to its own ~8px rounded corner. The `.app-root` radius has to match it:
 * a larger CSS radius leaves a sliver of the native frame visible between the
 * two curves. `data-platform="windows"` lets index.css pick that radius, and
 * `data-maximized` drops the radius entirely while maximized, since DWM draws
 * maximized windows with square corners.
 */
export function installWindowFrameSync(): void {
  const root = document.documentElement;
  if (!/Windows/i.test(navigator.userAgent)) return;
  root.setAttribute('data-platform', 'windows');

  const win = getCurrentWindow();
  const sync = () => {
    win
      .isMaximized()
      .then((max) => root.setAttribute('data-maximized', max ? 'true' : 'false'))
      .catch(() => {}); // outside Tauri (tests, plain browser): keep the default radius
  };
  sync();
  win.onResized(sync).catch(() => {});
}
