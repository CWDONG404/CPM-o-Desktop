/** Chaînes de la surface « desktop » (miroir de zh-CN/desktop.ts) : libellés par système et raisons d’échec des actions du client de bureau, et l’aide au partage d’écran. */
import type { desktop as zh } from '../zh-CN/desktop';
import type { Shape } from '../zh-CN';

export const desktop: Shape<typeof zh> = {
  reveal: {
    mac: 'Afficher dans le Finder',
    windows: 'Afficher dans l’Explorateur',
    linux: 'Ouvrir dans le gestionnaire de fichiers',
  },
  revealFailed: (reason) => `Impossible d’ouvrir l’emplacement : ${reason}`,
  openLinkFailed: (reason) => `Impossible d’ouvrir le lien dans un navigateur : ${reason}`,
  errors: {
    platform_unsupported: 'Cette action n’est pas disponible sur ce système',
    opener_unavailable: 'Aucun programme pour l’ouvrir n’a été trouvé sur ce système (Linux a besoin de xdg-open, généralement installé avec xdg-utils)',
    opener_failed: 'Le système n’a pas pu terminer l’ouverture',
  },
  screenShare: {
    mac: 'Le partage d’écran n’a pas démarré : le client de bureau ne prend pas en charge le partage d’écran intégré sous macOS antérieur à 15. Allez dans Réglages › À propos et mises à jour, cliquez sur « Ouvrir dans le navigateur », puis partagez depuis le navigateur.',
    windows: 'Le partage d’écran n’a pas démarré : le système n’a pas autorisé le client de bureau à partager l’écran. Vous pouvez aller dans Réglages › À propos et mises à jour, cliquer sur « Ouvrir dans le navigateur », puis partager depuis le navigateur.',
    linux: 'Le partage d’écran n’a pas démarré : le client de bureau ne prend pas en charge le partage d’écran intégré sous Linux. Allez dans Réglages › À propos et mises à jour, cliquez sur « Ouvrir dans le navigateur », puis partagez depuis le navigateur.',
    browser: 'Ce navigateur ne prend pas en charge le partage d’écran. Utilisez une version récente de Chrome, Edge ou Safari.',
  },
};
