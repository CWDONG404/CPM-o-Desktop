/** "readiness" surface (must mirror zh-CN/readiness.ts). */
import type { readiness as zh } from '../zh-CN/readiness';
import type { Shape } from '../zh-CN';

export const readiness: Shape<typeof zh> = {
  title: 'Disponibilité',
  refresh: 'Relancer le diagnostic',
  close: 'Fermer',
  cadence: 'Diagnostic automatique toutes les 30 secondes',
  summary: {
    checking: 'Diagnostic en cours…',
    unavailable: 'Diagnostic indisponible',
    unavailableHint: 'Impossible de joindre /health/precheck : vérifiez que le serveur tourne, puis cliquez sur « Relancer le diagnostic ».',
    ready: 'Tout est prêt, vous pouvez commencer',
    pending: (n) => `Vous pouvez commencer · ${n} point${n > 1 ? 's' : ''} à traiter`,
    blocked: (n) => `Encore ${n} point${n > 1 ? 's' : ''} avant de pouvoir commencer`,
    blockedNames: (names) => `Pas prêt : ${names.join(', ')}`,
    counts: (ok, total) => `${ok}/${total} OK`,
  },
  goHandle: 'Corriger',
  link: {
    title: 'Liaison vocale',
    line: (state) => `Liaison actuelle : ${state}`,
    lineWithReason: (state, reason) => `Liaison actuelle : ${state} (${reason})`,
    idle: 'inactive',
    unknown: 'inconnue',
  },
  entry: {
    open: 'Cliquer pour ouvrir le centre de disponibilité',
  },
  footer: {
    rerunGuide: 'Relancer l’assistant d’installation',
    rerunGuideHint: 'Tout reprendre depuis le début : choisir un modèle vocal, renseigner le point de terminaison, faire un essai.',
  },
};
