/**
 * zh-CN 整包（基准语言）：各 surface 文件在此汇总；`Messages` 类型由它推导，其它语言必须结构一致。
 */
import { about } from './about';
import { artifacts } from './artifacts';
import { asr } from './asr';
import { capabilities } from './capabilities';
import { canvas } from './canvas';
import { audio } from './audio';
import { activity } from './activity';
import { automation } from './automation';
import { chat } from './chat';
import { common } from './common';
import { desktop } from './desktop';
import { embedding } from './embedding';
import { mcp } from './mcp';
import { memory } from './memory';
import { onboarding } from './onboarding';
import { pageSettings } from './pageSettings';
import { pet } from './pet';
import { photos } from './photos';
import { readiness } from './readiness';
import { readingCompanion } from './readingCompanion';
import { replay } from './replay';
import { rotation } from './rotation';
import { settings } from './settings';
import { setup } from './setup';
import { tasks } from './tasks';
import { shell } from './shell';
import { start } from './start';
import { voices } from './voices';

export const zhCN = { common, shell, start, onboarding, setup, settings, about, chat, activity, replay, asr, audio, embedding, rotation, capabilities, canvas, mcp, readiness, pageSettings, voices, desktop, pet, photos, readingCompanion, memory, automation, tasks, artifacts };

/** 把字面量串放宽成 string、保留函数签名（其它语言只需同结构，不必同取值）。 */
export type Shape<T> = T extends string ? string : T extends (...args: infer A) => string ? (...args: A) => string : T extends object ? { [K in keyof T]: Shape<T[K]> } : T;
export type Messages = Shape<typeof zhCN>;
