/**
 * coding 前台：MiniCPM-o 5.5 自己调的前台工具（web_search / calculate / get_current_time …；foreground.tool 帧，只在 coding 前台会话下发）。
 * 同一 toolCallId 先到 running、后到终态：合并成一条——位置留在开始那一刻，状态 / 结果取最新。
 */
import type { ForegroundToolMessage, WireEventRecord } from '@cpmo/protocol';

/** 与协议 FOREGROUND_TOOL_STATUSES 一致；本地写一份只为不从协议包取运行时值（开发服务器的依赖预打包缓存不会跟着协议包重建刷新）。 */
const FOREGROUND_TOOL_STATUSES: readonly ForegroundToolMessage['status'][] = ['running', 'done', 'failed', 'aborted', 'recovered'];

export const FOREGROUND_TOOLS_MAX = 200;

export function mergeForegroundTool(list: readonly ForegroundToolMessage[], message: ForegroundToolMessage): ForegroundToolMessage[] {
  const previous = list.find((item) => item.toolCallId === message.toolCallId);
  const merged: ForegroundToolMessage =
    previous === undefined
      ? message
      : {
          ...previous,
          ...message,
          ts: Math.min(previous.ts, message.ts),
          ...(message.args === undefined && previous.args !== undefined ? { args: previous.args } : {}),
        };
  const rest = list.filter((item) => item.toolCallId !== message.toolCallId);
  rest.push(merged);
  return rest.sort((a, b) => a.ts - b.ts).slice(-FOREGROUND_TOOLS_MAX);
}

function normalize(payload: unknown): ForegroundToolMessage | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const raw = payload as Record<string, unknown>;
  if (raw.type !== 'foreground.tool' || typeof raw.toolCallId !== 'string' || typeof raw.name !== 'string' || typeof raw.ts !== 'number') return undefined;
  if (!(FOREGROUND_TOOL_STATUSES as readonly unknown[]).includes(raw.status)) return undefined;
  const text = (key: string): string | undefined => (typeof raw[key] === 'string' ? (raw[key] as string) : undefined);
  const args = text('args');
  const result = text('result');
  const reason = text('reason');
  return {
    type: 'foreground.tool',
    toolCallId: raw.toolCallId,
    name: raw.name,
    status: raw.status as ForegroundToolMessage['status'],
    ...(args !== undefined ? { args } : {}),
    ...(result !== undefined ? { result } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ts: raw.ts,
  };
}

/** 台账 foreground.tool 行 → 调用列表（脏行跳过；老台账没有这一型 → 空）。 */
export function rebuildForegroundTools(events: readonly WireEventRecord[]): ForegroundToolMessage[] {
  let list: ForegroundToolMessage[] = [];
  for (const record of events) {
    if (record.eventType !== 'foreground.tool') continue;
    let payload: unknown;
    try {
      payload = JSON.parse(record.eventJson);
    } catch {
      continue;
    }
    const message = normalize(payload);
    if (message !== undefined) list = mergeForegroundTool(list, message);
  }
  return list;
}

/** 一行里显示的参数要点：常见工具取那个关键参数（搜索词 / 算式 / 网址），其余显示原文摘要。 */
export function foregroundToolSubject(tool: Pick<ForegroundToolMessage, 'name' | 'args'>): string | undefined {
  if (tool.args === undefined) return undefined;
  try {
    const parsed = JSON.parse(tool.args) as Record<string, unknown>;
    for (const key of ['query', 'expression', 'url', 'keyword', 'question']) {
      if (typeof parsed[key] === 'string' && (parsed[key] as string).trim() !== '') return (parsed[key] as string).trim();
    }
  } catch {
    // 截断过的 JSON：显示原文
  }
  return tool.args;
}
