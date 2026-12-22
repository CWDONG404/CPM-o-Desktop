/** "pet" surface (en): text added to the desktop pet page (pet.html). Structure must match zh-CN. */
import type { pet as zh } from '../zh-CN/pet';
import type { Shape } from '../zh-CN';

export const pet: Shape<typeof zh> = {
  wake: {
    armed: 'Idle · call my name',
    kwsUnavailable: 'Idle · wake word not running',
    micDenied: 'Idle · no microphone access, calling my name won\'t wake me',
  },
};
