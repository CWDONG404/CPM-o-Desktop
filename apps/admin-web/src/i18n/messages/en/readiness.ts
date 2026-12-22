/** "readiness" surface (must mirror zh-CN/readiness.ts). */
import type { readiness as zh } from '../zh-CN/readiness';
import type { Shape } from '../zh-CN';

export const readiness: Shape<typeof zh> = {
  title: 'Readiness',
  refresh: 'Re-run checks',
  close: 'Close',
  cadence: 'Checks run automatically every 30 seconds',
  summary: {
    checking: 'Running checks…',
    unavailable: 'Health check unavailable',
    unavailableHint: 'Can’t reach /health/precheck. Make sure the server is running, then click “Re-run checks”.',
    ready: 'All set — ready to start',
    pending: (n) => `Ready to start · ${n} ${n === 1 ? 'item needs' : 'items need'} attention`,
    blocked: (n) => `${n} ${n === 1 ? 'item' : 'items'} left before you can start`,
    blockedNames: (names) => `Not ready: ${names.join(', ')}`,
    counts: (ok, total) => `${ok}/${total} OK`,
  },
  goHandle: 'Fix',
  link: {
    title: 'Voice link',
    line: (state) => `Current link: ${state}`,
    lineWithReason: (state, reason) => `Current link: ${state} (${reason})`,
    idle: 'idle',
    unknown: 'unknown',
  },
  entry: {
    open: 'Click to open Readiness',
  },
  footer: {
    rerunGuide: 'Re-run setup guide',
    rerunGuideHint: 'Walk through it again: pick a voice model, fill in the endpoint, say a test line.',
  },
};
