/** "voices" surface strings (must mirror zh-CN/voices.ts). */
import type { voices as zh } from '../zh-CN/voices';
import type { Shape } from '../zh-CN';

export const voices: Shape<typeof zh> = {
  names: {
    follow: 'Follow model settings',
    missing: 'Voice not found in the library',
    presets: {
      'o5-signature': 'Default · Gentle female',
      'zh-female-bright': 'Bright female',
      'zh-female-calm': 'Calm female',
      'zh-male-young': 'Young male',
      'zh-male-deep': 'Deep male',
      'en-female': 'British female',
      'en-male': 'British male',
    },
  },
  session: {
    replaced: (name: string, actual?: string): string =>
      `This model service did not use your chosen voice "${name}" and used ${actual !== undefined ? `"${actual}"` : 'its own voice'} instead. The service may not allow custom voices: try another model service, or switch back to the default voice in Settings › Voice.`,
    unreported: (name: string): string => `This model service did not confirm which voice it is using, so your chosen "${name}" may not be in effect.`,
    openSettings: 'Voice settings',
  },
};
