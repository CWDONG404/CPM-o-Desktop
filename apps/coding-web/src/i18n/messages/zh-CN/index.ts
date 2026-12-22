/**
 * zh-CN 整包（基准语言）：各 surface 文件在此汇总；`Messages` 类型由它推导，其它语言必须结构一致。
 */

import { common } from './common';
import { coding } from './coding';
import { chat } from './chat';
import { audio } from './audio';
import { desktop } from './desktop';
import { rotation } from './rotation';
import { voices } from './voices';
import { shell } from './shell';

export const zhCN = { common, shell, chat, audio, voices, rotation, desktop, coding };

/** 把字面量串放宽成 string、保留函数签名（其它语言只需同结构，不必同取值）。 */
export type Shape<T> = T extends string ? string : T extends (...args: infer A) => string ? (...args: A) => string : T extends object ? { [K in keyof T]: Shape<T[K]> } : T;
export type Messages = Shape<typeof zhCN>;
