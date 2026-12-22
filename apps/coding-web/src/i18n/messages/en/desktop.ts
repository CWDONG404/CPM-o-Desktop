/** "desktop" surface strings (must mirror zh-CN/desktop.ts): per-OS wording and failure reasons for desktop-client actions, and the in-app screen sharing hint. */
import type { desktop as zh } from '../zh-CN/desktop';
import type { Shape } from '../zh-CN';

export const desktop: Shape<typeof zh> = {
  reveal: {
    mac: 'Show in Finder',
    windows: 'Show in File Explorer',
    linux: 'Open in file manager',
  },
  revealFailed: (reason) => `Could not open the location: ${reason}`,
  openLinkFailed: (reason) => `Could not open the link in a browser: ${reason}`,
  errors: {
    platform_unsupported: 'This action is not available on this system',
    opener_unavailable: 'No program to open it with was found on this system (Linux needs xdg-open, usually installed with xdg-utils)',
    opener_failed: 'The system could not complete the open action',
  },
  screenShare: {
    mac: 'Screen sharing did not start: the desktop client does not support in-app screen sharing on macOS earlier than 15. Go to Settings › About & updates, click "Open in browser", then share from there.',
    windows: 'Screen sharing did not start: the system did not allow the desktop client to share the screen. You can go to Settings › About & updates, click "Open in browser", then share from there.',
    linux: 'Screen sharing did not start: the desktop client does not support in-app screen sharing on Linux. Go to Settings › About & updates, click "Open in browser", then share from there.',
    browser: 'This browser does not support screen sharing. Please use a recent Chrome, Edge or Safari.',
  },
};
