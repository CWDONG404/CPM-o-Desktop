/** Тексты раздела «photos» (структура должна совпадать с zh-CN/photos.ts). */
import type { photos as zh } from '../zh-CN/photos';
import type { Shape } from '../zh-CN';

export const photos: Shape<typeof zh> = {
  kind: 'Фото',
  takenToast: 'Фото готово — сохранено в «Результатах»',
  alt: (time: string): string => `Фото, снятое в ${time}`,
  previewHint: 'Нажмите, чтобы открыть в полном размере',
  missing: 'Этого фото больше нет',
  save: 'Сохранить',
  saveHint: 'Сохранить в папку «Загрузки»',
  savedToast: (file: string): string => `Сохранено в «Загрузки»: ${file}`,
  saveFailed: (reason: string): string => `Не удалось сохранить: ${reason}`,
  delete: 'Удалить',
  deleteConfirm: 'Удалить это фото?',
  deleteConfirmHint: 'Файл изображения тоже удалится, восстановить его будет нельзя.',
  deleteOk: 'Удалить',
  deleteCancel: 'Отмена',
  deletedToast: 'Фото удалено',
  deleteFailed: (reason: string): string => `Не удалось удалить: ${reason}`,
  artifacts: {
    filter: (n: number): string => `Фото ${n}`,
    title: (time: string): string => `Фото · ${time}`,
    resolution: 'Разрешение',
    size: 'Размер',
    takenAt: 'Снято',
    openSession: 'Открыть сеанс',
  },
  shutter: {
    countdownLabel: (seconds: number): string => `Снимок через ${seconds} с`,
  },
};
