/** Поверхность «pet» (ru): тексты, добавленные на страницу настольного питомца (pet.html). Структура — как у zh-CN. */
import type { pet as zh } from '../zh-CN/pet';
import type { Shape } from '../zh-CN';

export const pet: Shape<typeof zh> = {
  wake: {
    armed: 'Ожидание · позовите меня по имени',
    kwsUnavailable: 'Ожидание · слово-активатор не работает',
    micDenied: 'Ожидание · нет доступа к микрофону, на имя не отзовусь',
  },
};
