/** "photos" surface strings (must mirror zh-CN/photos.ts). */
import type { photos as zh } from '../zh-CN/photos';
import type { Shape } from '../zh-CN';

export const photos: Shape<typeof zh> = {
  kind: 'Photo',
  takenToast: 'Photo taken — saved to Artifacts',
  alt: (time: string): string => `Photo taken at ${time}`,
  previewHint: 'Click to view full size',
  missing: 'This photo is no longer available',
  save: 'Save',
  saveHint: 'Save to your Downloads folder',
  savedToast: (file: string): string => `Saved to Downloads: ${file}`,
  saveFailed: (reason: string): string => `Couldn’t save: ${reason}`,
  delete: 'Delete',
  deleteConfirm: 'Delete this photo?',
  deleteConfirmHint: 'The image file is deleted too and can’t be recovered.',
  deleteOk: 'Delete',
  deleteCancel: 'Cancel',
  deletedToast: 'Photo deleted',
  deleteFailed: (reason: string): string => `Couldn’t delete: ${reason}`,
  artifacts: {
    filter: (n: number): string => `Photos ${n}`,
    title: (time: string): string => `Photo · ${time}`,
    resolution: 'Resolution',
    size: 'Size',
    takenAt: 'Taken',
    openSession: 'Open session',
  },
  shutter: {
    countdownLabel: (seconds: number): string => `Taking a photo in ${seconds} s`,
  },
};
