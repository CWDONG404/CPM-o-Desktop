/** Строки поверхности «start» (должны повторять zh-CN/start.ts). */
import type { start as zh } from '../zh-CN/start';
import type { Shape } from '../zh-CN';
import { plural } from './plural';

export const start: Shape<typeof zh> = {
  greeting: {
    night: 'Уже поздно.',
    morning: 'Доброе утро.',
    afternoon: 'Добрый день.',
    evening: 'Добрый вечер.',
  },
  brief: {
    lastTime: (brief: string): string => `В прошлый раз: ${brief}`,
    firstMeeting: 'Это ваша первая встреча. Скажите что-нибудь — постепенно он вас запомнит.',
    seeMemory: 'Посмотреть, что он помнит',
  },
  backgroundRecap: {
    lead: (done: number, failed: number, afterSession = true): string => {
      const since = afterSession ? 'После прошлого сеанса в фоне' : 'В фоне';
      return done > 0 && failed > 0
        ? `${since} ${plural(done, 'выполнена', 'выполнено', 'выполнено')} ${done} ${plural(done, 'задача', 'задачи', 'задач')}, а ${failed} выполнить не удалось`
        : done > 0
          ? `${since} ${plural(done, 'выполнена', 'выполнено', 'выполнено')} ${done} ${plural(done, 'задача', 'задачи', 'задач')}`
          : `${since} не удалось выполнить ${failed} ${plural(failed, 'задачу', 'задачи', 'задач')}`;
    },
    list: (items: string[], more: number): string =>
      `: ${items.join('; ')}${more > 0 ? ` и ещё ${more} ${plural(more, 'задача', 'задачи', 'задач')}` : ''}.`,
    view: 'Посмотреть',
    dismiss: 'Больше не напоминать',
  },
  mic: {
    startTalking: 'Начать говорить',
    connecting: 'Подключение…',
    sharedMemory: 'Общая память',
  },
  pet: {
    label: 'Настольный питомец',
    tooltip: {
      on: 'Питомец: включён. Нажмите, чтобы выключить',
      off: 'Питомец: выключен. Нажмите, чтобы включить',
      hidden: 'Питомец: временно скрыт. Нажмите, чтобы показать',
    },
    state: {
      on: 'Питомец: включён',
      off: 'Питомец: выключен',
      hidden: 'Питомец: временно скрыт',
    },
    toggleFailed: (reason: string): string => `Не удалось переключить питомца: ${reason}`,
  },
  summary: {
    thisSession: (parts: string): string => `Этот сеанс: ${parts}`,
    showOptions: 'Параметры сеанса',
    hideOptions: 'Скрыть параметры',
  },
  group: {
    label: 'Группа для нового сеанса',
    defaultGroup: 'Группа по умолчанию',
  },
  channels: {
    text: 'Текст',
    voice: 'Голос',
    video: 'Видео',
    toolCalls: 'Вызовы инструментов',
    tripleComingSoon: 'Текст + голос + видео — скоро',
    voiceWith: (model: string): string => `Голос (${model})`,
    videoUnsupported: 'GPT-Live не поддерживает видео',
    toolCallsGptLive: 'GPT-Live не вызывает инструменты на переднем плане: поиск и действия по-прежнему передаются фону',
  },
  request: {
    label: 'Этот сеанс запрашивает',
    hint: '· С видео — mode=video; без вызовов инструментов сеанс идёт как обычный дуплекс, и «Передать в фон» недоступно',
    tooltip: 'mode — модальность ввода этого сеанса: audio = только голос, video = голос + изображение. fc — function calling: может ли голосовая модель переднего плана вызывать инструменты (включая «Передать в фон»).',
  },
  options: {
    videoSource: 'Источник видео',
    camera: 'Камера',
    screenShare: 'Демонстрация экрана',
    screenWithCamera: 'Экран + камера',
    memorySpace: 'Пространство памяти',
    sharedMemory: 'Общая память',
    sharedMemoryEmpty: 'Общая память · пусто',
    sharedMemoryWithCount: (n: number): string => `Общая память · ${n} ${plural(n, 'запись', 'записи', 'записей')}`,
    sharedMemoryAtLeast: (n: number): string => `Общая память · ${n}+ записей`,
    separateSpace: (name: string): string => `Отдельное пространство · ${name}`,
    newSpacePlaceholder: 'Имя нового отдельного пространства (например, test)',
    useIt: 'Использовать',
    permission: 'Разрешения',
    permissionGlobal: 'Глобально',
    permissionGlobalHint: 'Изменить здесь — то же, что изменить в Настройки › Разрешения и безопасность: действует для всех сеансов и фоновых задач',
    promptLanguage: 'Язык',
    promptLanguageAuto: (label: string): string => `Как в интерфейсе (${label})`,
    promptLanguageCustom: (label: string, tag: string): string => `${label} · ${tag}`,
    promptLanguageHint: 'На каком языке системные промпты этого сеанса (промпты каждого языка — в Настройки › Системные промпты)',
    muteOnConnect: 'Начать с выключенным микрофоном',
    shareFullText: 'Передавать полный текст фоновым задачам',
  },
  running: {
    title: 'Ещё выполняется в фоне',
    count: (n: number): string => `${n}`,
    startedAtStep: (clock: string, step: number): string => `Запущена в ${clock} · шаг ${step}`,
  },
};
