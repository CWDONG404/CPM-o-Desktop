/**
 * 配置注册表文案覆盖层：服务端注册表（core 插件 schema）的 namespace 标签 / 说明与字段标签 / 说明是中文原文，
 * 前端按当前语言用本目录的覆盖层替换（namespace.key 定位）。缺项回落：目标语言 → en → 服务端原文。
 *
 * 覆盖层文件（config/<locale>.ts）由 docs/config-reference.md 生成 / 翻译，键必须与注册表一致（有测试对照 config.example.json）。
 * 只替换展示文案（label / help / description），绝不改 key / kind / value / enumOptions。
 */
import type { ConfigFieldDescriptor, ConfigNamespaceDescriptor } from '../../types/api';
import { SOURCE_LOCALE, type Locale } from '../locale';
import { en } from './en';
import { fr } from './fr';
import { ja } from './ja';
import { ko } from './ko';
import { ru } from './ru';

export interface NamespaceText {
  label: string;
  description?: string;
}

export interface FieldText {
  label: string;
  help?: string;
}

export interface ConfigOverlay {
  namespaces: Record<string, NamespaceText>;
  /** 键为 `namespace.fieldKey`。 */
  fields: Record<string, FieldText>;
}

/**
 * 自带插件的覆盖层（本发行独有的 core 插件，其 namespace / 字段说明只有装了它才有意义）：
 * `./internal/*.ts` 各导出一份 `overlays`，在模块求值期并进来；目录缺席（公开发行）时 glob 得到空集。
 */
const EXTRA = import.meta.glob<{ overlays?: Partial<Record<Locale, ConfigOverlay>> }>('./internal/*.ts', { eager: true });

function mergeOverlay(base: ConfigOverlay, extra: ConfigOverlay): ConfigOverlay {
  return { namespaces: { ...base.namespaces, ...extra.namespaces }, fields: { ...base.fields, ...extra.fields } };
}

function withExtras(base: Partial<Record<Locale, ConfigOverlay>>): Partial<Record<Locale, ConfigOverlay>> {
  const out: Partial<Record<Locale, ConfigOverlay>> = { ...base };
  for (const mod of Object.values(EXTRA)) {
    for (const [locale, overlay] of Object.entries(mod.overlays ?? {}) as [Locale, ConfigOverlay][]) {
      const own = out[locale];
      out[locale] = own === undefined ? overlay : mergeOverlay(own, overlay);
    }
  }
  return out;
}

const OVERLAYS: Partial<Record<Locale, ConfigOverlay>> = withExtras({ en, fr, ru, ja, ko });
/** 回落基准（en + 自带插件的 en 条目）。 */
const BASE: ConfigOverlay = OVERLAYS.en ?? en;

export function getConfigOverlay(locale: Locale): ConfigOverlay | undefined {
  return OVERLAYS[locale];
}

function pickNamespace(locale: Locale, namespace: string): NamespaceText | undefined {
  const own = OVERLAYS[locale]?.namespaces[namespace];
  const base = BASE.namespaces[namespace];
  if (own === undefined) return base;
  return { label: own.label, description: own.description ?? base?.description };
}

function pickField(locale: Locale, namespace: string, key: string): FieldText | undefined {
  const id = `${namespace}.${key}`;
  const own = OVERLAYS[locale]?.fields[id];
  const base = BASE.fields[id];
  if (own === undefined) return base;
  return { label: own.label, help: own.help ?? base?.help };
}

function localizeField(locale: Locale, namespace: string, field: ConfigFieldDescriptor): ConfigFieldDescriptor {
  const text = pickField(locale, namespace, field.key);
  if (text === undefined) return field;
  return {
    ...field,
    uiHint: {
      ...field.uiHint,
      label: text.label,
      ...(text.help !== undefined ? { help: text.help } : {}),
    },
  };
}

/** 按语言替换注册表描述里的展示文案；zh-CN（原文语言）原样返回。 */
export function localizeDescriptor(descriptor: ConfigNamespaceDescriptor, locale: Locale): ConfigNamespaceDescriptor {
  if (locale === SOURCE_LOCALE) return descriptor;
  const text = pickNamespace(locale, descriptor.namespace);
  return {
    ...descriptor,
    ...(text !== undefined ? { label: text.label, ...(text.description !== undefined ? { description: text.description } : {}) } : {}),
    fields: descriptor.fields.map((field) => localizeField(locale, descriptor.namespace, field)),
  };
}

export function localizeDescriptors(descriptors: ConfigNamespaceDescriptor[], locale: Locale): ConfigNamespaceDescriptor[] {
  return locale === SOURCE_LOCALE ? descriptors : descriptors.map((descriptor) => localizeDescriptor(descriptor, locale));
}
