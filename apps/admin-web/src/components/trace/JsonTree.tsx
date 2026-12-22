/**
 * 只读 JSON 折叠树（jt-* 树：
 * 默认展开两层 + 搜索高亮；重写为 inline style，零新依赖）。
 * 差异：搜索只展开命中路径而非全树；__media 摘要占位特显 kind/bytes/preview。
 */
import { useState } from 'react';
import { Tag } from 'antd';
import { ACCENT_INK, FONT_UTILITY, TEXT_SECONDARY, accentRgba, inkRgba } from '../../theme/tokens';
import { formatBytes } from './traceModel';

const INDENT_PX = 14;
const LEAF_MAX_CHARS = 200;
const HIGHLIGHT_BG = accentRgba(0.18);
const KEY_COLOR = ACCENT_INK;
const NUM_COLOR = '#0072b2';

interface MediaSummaryLike {
  __media: true;
  kind: string;
  bytes: number;
  preview48?: string;
  index?: number;
}

function asMediaSummary(value: unknown): MediaSummaryLike | null {
  if (value === null || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  return record.__media === true && typeof record.kind === 'string' && typeof record.bytes === 'number'
    ? (value as MediaSummaryLike)
    : null;
}

function entriesOf(value: object): ReadonlyArray<readonly [string, unknown]> {
  return Array.isArray(value)
    ? value.map((item, index) => [String(index), item] as const)
    : Object.entries(value as Record<string, unknown>);
}

function hits(text: string, query: string): boolean {
  return query !== '' && text.toLowerCase().includes(query);
}

/** 子树内是否有命中（命中路径自动展开用；单事件载荷规模小，递归成本可忽略）。 */
function subtreeHits(key: string | null, value: unknown, query: string): boolean {
  if (query === '') return false;
  if (key !== null && hits(key, query)) return true;
  if (asMediaSummary(value) !== null) return hits(JSON.stringify(value), query);
  if (value !== null && typeof value === 'object') {
    return entriesOf(value).some(([childKey, childValue]) => subtreeHits(childKey, childValue, query));
  }
  return hits(String(value), query);
}

function KeyLabel({ name, query }: { name: string | null; query: string }) {
  if (name === null) return null;
  return (
    <>
      <span style={{ color: KEY_COLOR, background: hits(name, query) ? HIGHLIGHT_BG : undefined }}>{name}</span>
      <span style={{ color: TEXT_SECONDARY }}>: </span>
    </>
  );
}

function JsonNode({ name, value, depth, query }: { name: string | null; value: unknown; depth: number; query: string }) {
  const [open, setOpen] = useState(depth < 2);
  const indent = depth === 0 ? 0 : INDENT_PX;

  const media = asMediaSummary(value);
  if (media !== null) {
    return (
      <div style={{ marginLeft: indent }} title="媒体已在 core 侧摘要化，原始内容不落台账">
        <KeyLabel name={name} query={query} />
        <Tag bordered={false} style={{ fontSize: 11, lineHeight: '16px' }}>
          媒体 · {media.kind}
        </Tag>
        <span style={{ color: NUM_COLOR }}>{formatBytes(media.bytes)}</span>
        {media.index !== undefined && <span style={{ color: TEXT_SECONDARY }}>（帧 #{media.index}）</span>}
        {media.preview48 !== undefined && media.preview48 !== '' && (
          <span style={{ color: TEXT_SECONDARY, wordBreak: 'break-all' }}> {media.preview48}…</span>
        )}
      </div>
    );
  }

  if (value !== null && typeof value === 'object') {
    const entries = entriesOf(value);
    const expanded = query !== '' ? open || subtreeHits(name, value, query) : open;
    return (
      <div style={{ marginLeft: indent }}>
        <button
          type="button"
          onClick={() => setOpen(!expanded)}
          aria-expanded={expanded}
          style={{ border: 'none', background: 'none', padding: '0 4px 0 0', cursor: 'pointer', color: TEXT_SECONDARY, font: 'inherit' }}
        >
          {expanded ? '▾' : '▸'}
        </button>
        <KeyLabel name={name} query={query} />
        <span style={{ color: TEXT_SECONDARY }}>{Array.isArray(value) ? `[${entries.length}]` : `{${entries.length}}`}</span>
        {expanded &&
          entries.map(([childKey, childValue]) => (
            <JsonNode key={childKey} name={childKey} value={childValue} depth={depth + 1} query={query} />
          ))}
      </div>
    );
  }

  const raw = typeof value === 'string' ? value : String(value);
  const display =
    typeof value === 'string' ? `"${raw.length > LEAF_MAX_CHARS ? `${raw.slice(0, LEAF_MAX_CHARS)}…` : raw}"` : raw;
  return (
    <div style={{ marginLeft: indent, paddingLeft: 12 }}>
      <KeyLabel name={name} query={query} />
      <span
        style={{
          color: typeof value === 'number' || typeof value === 'boolean' ? NUM_COLOR : inkRgba(0.82),
          background: hits(raw, query) ? HIGHLIGHT_BG : undefined,
          wordBreak: 'break-all',
        }}
      >
        {display}
      </span>
    </div>
  );
}

export interface JsonTreeProps {
  value: unknown;
  /** 搜索词：命中 key/值高亮，命中路径自动展开。 */
  search: string;
}

export function JsonTree({ value, search }: JsonTreeProps) {
  const query = search.trim().toLowerCase();
  return (
    <div style={{ fontFamily: FONT_UTILITY, fontSize: 12, lineHeight: 1.8 }}>
      {typeof value === 'string' ? (
        // eventJson 解析失败时的原样兜底。
        <pre style={{ margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{value}</pre>
      ) : (
        <JsonNode name={null} value={value} depth={0} query={query} />
      )}
    </div>
  );
}
