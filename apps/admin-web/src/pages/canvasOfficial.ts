/**
 * 官方内置画布模板（tpl_official_*）的**展示层**本地化：名字与演示用示例标签按界面语言显示，库里的模板一个字不改。
 *
 * 为什么只在展示层做：模板是用户数据（可改可删、「恢复官方模板」按出厂定义覆盖），翻译了库里的行就等于替用户改数据；
 * 而官方模板的 id 是稳定的机器标识，正好当文案 key。文案在 i18n/messages/<locale>/canvas.ts 的 official 一节，
 * zh-CN 那份即出厂原文（与 packages/core 的种子逐字一致，test/canvas-i18n.test.ts 钉住）。
 *
 * 口径（避免盖掉用户的改动）：
 * - 名字：与出厂原名逐字相同才换，用户改过名就按用户的；
 * - 示例数据：只替换与出厂标签逐字相同的字符串（整串相等，不做子串匹配），用户自己填的标签原样保留；
 * - 自定义页代码（正弦波演示）：只把出厂标签文本换成对应译文，代码结构、接口调用、数值一个字不动——运行语义不变；
 * - 中文界面下替换表为空，直接返回原记录（引用不变，不触发重渲染）。
 *
 * 编辑弹窗拿到的始终是原始记录（pages/CanvasTemplatesPage 只把展示用副本交给预览 / 详情 / 直接运行）。
 */
import { SOURCE_LOCALE } from '../i18n/locale';
import { getMessages, type Messages } from '../i18n/messages';
import { OFFICIAL_TEMPLATE_PREFIX, type CanvasTemplateRecord } from '../store/canvases';

export type CanvasMessages = Messages['canvas'];
type OfficialKey = keyof CanvasMessages['official']['names'];

/** 出厂原文（zh-CN 文案包即种子的镜像）。 */
function seed(): CanvasMessages['official'] {
  return getMessages(SOURCE_LOCALE).canvas.official;
}

/** 记录是哪一个官方模板（非官方 / 不认识的官方 id 回 null）。 */
export function officialTemplateKey(record: Pick<CanvasTemplateRecord, 'id'>): OfficialKey | null {
  if (!record.id.startsWith(OFFICIAL_TEMPLATE_PREFIX)) return null;
  const key = record.id.slice(OFFICIAL_TEMPLATE_PREFIX.length);
  return Object.prototype.hasOwnProperty.call(seed().names, key) ? (key as OfficialKey) : null;
}

/** 出厂标签 → 当前语言标签（同值的不入表；表空 = 不用替换）。 */
function labelMap(key: OfficialKey, canvas: CanvasMessages): Map<string, string> {
  const from: Record<string, string> = seed().samples[key];
  const to: Record<string, string> = canvas.official.samples[key];
  const map = new Map<string, string>();
  for (const [slot, source] of Object.entries(from)) {
    const target = to[slot];
    if (target !== undefined && target !== source) map.set(source, target);
  }
  return map;
}

/** 示例数据里的标签整串替换（没命中的原样返回，整体没变就返回原引用）。 */
function relabel(value: unknown, map: ReadonlyMap<string, string>): unknown {
  if (typeof value === 'string') return map.get(value) ?? value;
  if (Array.isArray(value)) {
    const next = value.map((item) => relabel(item, map));
    return next.some((item, index) => item !== value[index]) ? next : value;
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>);
    const next = entries.map(([key, item]) => [key, relabel(item, map)] as const);
    return next.some(([, item], index) => item !== entries[index]![1]) ? Object.fromEntries(next) : value;
  }
  return value;
}

/** 自定义页代码里的标签文本替换（只换文本，不碰结构与接口调用）。 */
function relabelText(text: string, map: ReadonlyMap<string, string>): string {
  let out = text;
  for (const [from, to] of map) out = out.split(from).join(to);
  return out;
}

/** 自定义页渲染源：代码里的标签换成当前语言；一处没命中就返回原引用。 */
function relabelSource(source: CanvasTemplateRecord['source'], map: ReadonlyMap<string, string>): CanvasTemplateRecord['source'] {
  if (source.kind !== 'custom') return source;
  const code = source.code;
  const next = {
    ...code,
    html: relabelText(code.html, map),
    ...(code.css !== undefined ? { css: relabelText(code.css, map) } : {}),
    ...(code.js !== undefined ? { js: relabelText(code.js, map) } : {}),
  };
  const changed = next.html !== code.html || next.css !== code.css || next.js !== code.js;
  return changed ? { ...source, code: next } : source;
}

/**
 * 展示用记录：官方模板按当前语言换名字与示例标签；其它模板（含用户自建、用户改过的官方模板字段）原样返回。
 * 返回值只用于渲染，写回服务端一律用原始记录。
 */
export function displayTemplate(record: CanvasTemplateRecord, canvas: CanvasMessages): CanvasTemplateRecord {
  const key = officialTemplateKey(record);
  if (key === null) return record;
  const map = labelMap(key, canvas);
  const name = record.name === seed().names[key] ? canvas.official.names[key] : record.name;
  const dataExample = map.size === 0 ? record.dataExample : relabel(record.dataExample, map);
  const source = map.size === 0 ? record.source : relabelSource(record.source, map);
  if (name === record.name && dataExample === record.dataExample && source === record.source) return record;
  return { ...record, name, dataExample, source };
}
