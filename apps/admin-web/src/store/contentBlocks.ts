/**
 * 内容块（大段代码 / 文件编辑 / 长文卡片）的浏览器侧归一化。
 *
 * 与 store/cards.ts 的关系：两套并行、互不调用。cards.ts 管 show_card 六型，
 * 本文件管 content.block 三型——刻意不合并，因为飞书需求的红线是
 * "不改动原有收 card 逻辑"（合并会把新类型的风险带进既有通路）。
 *
 * 纪律与 cards.ts 一致：不引 zod（前端包体积红线），手写严格校验；
 * 坏数据一律回 null 丢弃，绝不因为一张坏卡挡住整条流。
 */
import type { ContentBlockLike } from '@cpmo/protocol';

export const CONTENT_BLOCK_KINDS = ['code', 'diff', 'markdown'] as const;

const LANGUAGES = [
  'plain',
  'python',
  'typescript',
  'javascript',
  'tsx',
  'jsx',
  'json',
  'yaml',
  'toml',
  'bash',
  'shell',
  'sql',
  'html',
  'css',
  'go',
  'rust',
  'java',
  'kotlin',
  'swift',
  'c',
  'cpp',
  'csharp',
  'php',
  'ruby',
  'lua',
  'r',
  'markdown',
  'diff',
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function nullableString(value: unknown): boolean {
  return value === null || typeof value === 'string';
}

function nonNegativeInt(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function validHunk(value: unknown): boolean {
  return (
    isRecord(value) &&
    exactKeys(value, ['header', 'lines']) &&
    nullableString(value.header) &&
    Array.isArray(value.lines) &&
    value.lines.every((line) => typeof line === 'string')
  );
}

const BASE_KEYS = ['kind', 'blockId', 'title', 'subtitle', 'language', 'body', 'lineCount', 'charCount', 'truncated'];

function validBase(block: Record<string, unknown>): boolean {
  return (
    typeof block.blockId === 'string' &&
    block.blockId !== '' &&
    typeof block.title === 'string' &&
    nullableString(block.subtitle) &&
    typeof block.language === 'string' &&
    (LANGUAGES as readonly string[]).includes(block.language) &&
    typeof block.body === 'string' &&
    nonNegativeInt(block.lineCount) &&
    nonNegativeInt(block.charCount) &&
    typeof block.truncated === 'boolean'
  );
}

/** 严格校验一块内容（渲染前防御；坏块回 null）。 */
export function normalizeContentBlock(raw: unknown): ContentBlockLike | null {
  if (!isRecord(raw) || typeof raw.kind !== 'string') return null;
  if (!validBase(raw)) return null;
  switch (raw.kind) {
    case 'code':
      if (!exactKeys(raw, [...BASE_KEYS, 'filePath'])) return null;
      if (!nullableString(raw.filePath)) return null;
      return raw as unknown as ContentBlockLike;
    case 'diff':
      if (!exactKeys(raw, [...BASE_KEYS, 'filePath', 'hunks', 'addedLines', 'removedLines'])) return null;
      if (!nullableString(raw.filePath)) return null;
      if (!Array.isArray(raw.hunks) || !raw.hunks.every(validHunk)) return null;
      if (!nonNegativeInt(raw.addedLines) || !nonNegativeInt(raw.removedLines)) return null;
      return raw as unknown as ContentBlockLike;
    case 'markdown':
      if (!exactKeys(raw, BASE_KEYS)) return null;
      return raw as unknown as ContentBlockLike;
    default:
      return null;
  }
}

/** 卡片摘要行（活动流芯片/列表项用；一行说清这是什么）。 */
export function describeContentBlock(block: ContentBlockLike): string {
  const lines = `${block.lineCount} 行`;
  if (block.kind === 'diff') {
    return `${lines} · +${block.addedLines} −${block.removedLines}`;
  }
  if (block.kind === 'code' && block.filePath !== null) {
    return `${block.filePath} · ${lines}`;
  }
  return lines;
}
