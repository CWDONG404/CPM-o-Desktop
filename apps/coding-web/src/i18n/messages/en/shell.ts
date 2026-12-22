/** "shell" surface strings (must mirror zh-CN/shell.ts). */
import type { shell as zh } from '../zh-CN/shell';
import type { Shape } from '../zh-CN';

export const shell: Shape<typeof zh> = {
  session: {
    sessionAt: (hm: string): string => `Session at ${hm}`,
    sessionSince: (clock: string): string => `Session since ${clock}`,
  },
  voiceLink: {
    dialect: (dialect: string): string => ` (protocol ${dialect})`,
    label: {
      loading: 'Link status unknown',
      unconfigured: 'Voice model not configured',
      misconfigured: 'Voice model misconfigured',
      refAudioUnavailable: 'Reference audio unavailable',
      ready: 'Voice model configured',
      connecting: 'Connecting to voice model…',
      queued: ({ position, length, wait }: { position?: number; length?: number; wait?: string }): string => {
        const where =
          position !== undefined ? `position ${position}${length !== undefined ? ` of ${length}` : ''}` : length !== undefined ? `${length} in queue` : undefined;
        const parts = [where, wait].filter((part): part is string => part !== undefined);
        return parts.length > 0 ? `Queued (${parts.join(', ')})` : 'Queued…';
      },
      switching: 'Context limit reached. Processing, input paused…',
      preparing: 'Preparing model…',
      preparingCatchUp: ({ units, seconds }: { units: number; seconds?: number }): string =>
        seconds !== undefined ? `Preparing model… (about ${seconds} s left)` : `Preparing model… (${units} s of audio still queued)`,
      connected: 'Voice model connected',
      connectedLagging: (units: number): string => `Voice model connected (about ${units} s behind real time; replies will be delayed)`,
      failed: 'Cannot reach voice model',
      failedBusy: 'Voice model channel is busy',
      failedClosed: 'Connection to voice model closed',
      failedDisabled: 'Session access is disabled',
      failedUnavailable: 'Voice session service not ready',
    },
    tag: {
      connected: 'Connected',
      unconfigured: 'Not configured',
      misconfigured: 'Misconfigured',
      failed: 'Connection failed',
      connecting: 'Connecting',
      queued: (position?: number): string => (position !== undefined ? `Queued · #${position}` : 'Queued'),
      switching: 'Processing',
      preparing: 'Preparing',
    },
    queue: {
      waitSeconds: (n: number): string => `about ${n} s`,
      waitMinutes: (n: number): string => `about ${n} min`,
    },
  },
  channels: {
    text: 'Text',
    voice: 'Voice',
    video: 'Video',
    toolCalls: 'Tool calls',
  },
};
