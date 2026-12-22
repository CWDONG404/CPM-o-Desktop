/** English pack (structure enforced by the zh-CN `Messages` type). */
import type { Messages } from '../zh-CN';

import { common } from './common';
import { coding } from './coding';
import { chat } from './chat';
import { audio } from './audio';
import { desktop } from './desktop';
import { rotation } from './rotation';
import { voices } from './voices';
import { shell } from './shell';

export const en: Messages = { common, shell, chat, audio, voices, rotation, desktop, coding };
