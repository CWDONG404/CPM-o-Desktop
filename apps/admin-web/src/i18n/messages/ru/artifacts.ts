/** Тексты поверхности «artifacts» (структура должна совпадать с zh-CN/artifacts.ts): страница «Результаты». */
import type { artifacts as zh } from '../zh-CN/artifacts';
import type { Shape } from '../zh-CN';

export const artifacts: Shape<typeof zh> = {
  description: 'Что фон сделал и что снял: артефакты, заметки, вывод команд и фото — по дням',
  searchPlaceholder: 'Полнотекстовый + смысловой поиск',
  all: (n: number): string => `Все ${n}`,
  empty: 'Пока пусто — поручите что-нибудь ассистенту в разговоре.',
  emptyFiltered: 'Ничего не подходит под условия.',
  taskRef: (id: string): string => `Задача ${id}`,
  runNotExited: '[завершилась ненормально]',
  resizeHandle: 'Потяните, чтобы изменить ширину панели деталей',
  closeDetail: 'Закрыть детали',
  loadingBody: 'Загружаем полный текст…',
  bodyUnavailable: '(Полный текст недоступен: возможно, он уже очищен или лежит в другом пространстве памяти — показан предпросмотр)',
};
