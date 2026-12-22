/** "readiness" surface (must mirror zh-CN/readiness.ts). */
import type { readiness as zh } from '../zh-CN/readiness';
import type { Shape } from '../zh-CN';

export const readiness: Shape<typeof zh> = {
  title: 'Готовность',
  refresh: 'Проверить снова',
  close: 'Закрыть',
  cadence: 'Проверка запускается автоматически каждые 30 секунд',
  summary: {
    checking: 'Идёт проверка…',
    unavailable: 'Проверка недоступна',
    unavailableHint: 'Не удаётся обратиться к /health/precheck: убедитесь, что сервер запущен, и нажмите «Проверить снова».',
    ready: 'Всё готово, можно начинать',
    pending: (n) => `Можно начинать · требуют внимания: ${n}`,
    blocked: (n) => `До старта осталось пунктов: ${n}`,
    blockedNames: (names) => `Не готово: ${names.join(', ')}`,
    counts: (ok, total) => `В норме: ${ok}/${total}`,
  },
  goHandle: 'Исправить',
  link: {
    title: 'Голосовое соединение',
    line: (state) => `Текущее соединение: ${state}`,
    lineWithReason: (state, reason) => `Текущее соединение: ${state} (${reason})`,
    idle: 'простаивает',
    unknown: 'неизвестно',
  },
  entry: {
    open: 'Нажмите, чтобы открыть центр готовности',
  },
  footer: {
    rerunGuide: 'Запустить мастер настройки заново',
    rerunGuideHint: 'Пройти всё с начала: выбрать голосовую модель, указать адрес, сказать пробную фразу.',
  },
};
