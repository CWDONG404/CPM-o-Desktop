/** Textes de la surface « photos » (doivent refléter zh-CN/photos.ts). */
import type { photos as zh } from '../zh-CN/photos';
import type { Shape } from '../zh-CN';

export const photos: Shape<typeof zh> = {
  kind: 'Photo',
  takenToast: 'Photo prise — enregistrée dans Résultats',
  alt: (time: string): string => `Photo prise à ${time}`,
  previewHint: 'Cliquer pour voir en taille réelle',
  missing: 'Cette photo n’est plus disponible',
  save: 'Enregistrer',
  saveHint: 'Enregistrer dans le dossier Téléchargements',
  savedToast: (file: string): string => `Enregistrée dans Téléchargements : ${file}`,
  saveFailed: (reason: string): string => `Échec de l’enregistrement : ${reason}`,
  delete: 'Supprimer',
  deleteConfirm: 'Supprimer cette photo ?',
  deleteConfirmHint: 'Le fichier image est supprimé aussi, sans retour possible.',
  deleteOk: 'Supprimer',
  deleteCancel: 'Annuler',
  deletedToast: 'Photo supprimée',
  deleteFailed: (reason: string): string => `Échec de la suppression : ${reason}`,
  artifacts: {
    filter: (n: number): string => `Photos ${n}`,
    title: (time: string): string => `Photo · ${time}`,
    resolution: 'Résolution',
    size: 'Taille',
    takenAt: 'Prise le',
    openSession: 'Ouvrir la session',
  },
  shutter: {
    countdownLabel: (seconds: number): string => `Photo dans ${seconds} s`,
  },
};
