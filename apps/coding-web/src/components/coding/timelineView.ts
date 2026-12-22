/**
 * 过程时间线的展示整理（纯函数）：
 * - 已结束的一轮去掉末尾的 agent 正文（那就是最终结果，抽屉里另有结果区，不重复）；
 * - 连续 ≥3 个工具调用折成一组（「执行了 5 个操作：3 条命令 · 2 个文件」），夹在中间的思考一起收进组里（codex 每步之间都有一句思考，
 *   不并进去就永远凑不成组）；组里有在跑 / 失败的、或是正在跑那一轮的最后一组时默认展开。
 */
import type { CodingTimelineItem, CodingToolKind } from '@cpmo/protocol';

/** 同 @cpmo/protocol 的 SPOKEN_SUMMARY_MARKER（protocol 编译产物是 CommonJS，界面只从它引类型，值在这里抄一份）。 */
const SPOKEN_SUMMARY_MARKER = '【口播摘要】';

/** agent 正文里我们要求它输出的「【口播摘要】…」那一行（给 MiniCPM-o 5.5 念的，屏幕上不显示）。 */
export function withoutSpokenMarker(text: string): string {
  const index = text.lastIndexOf(SPOKEN_SUMMARY_MARKER);
  if (index === -1) return text;
  const lineEnd = text.indexOf('\n', index);
  return `${text.slice(0, index)}${lineEnd === -1 ? '' : text.slice(lineEnd + 1)}`.trimEnd();
}

export type ToolItem = Extract<CodingTimelineItem, { kind: 'tool' }>;
export type ThoughtItem = Extract<CodingTimelineItem, { kind: 'thought' }>;
export type TimelineNode =
  | { kind: 'item'; item: CodingTimelineItem }
  /** items：组里按顺序的工具与思考；tools：其中的工具（计数 / 状态用）。 */
  | { kind: 'group'; id: string; items: Array<ToolItem | ThoughtItem>; tools: ToolItem[]; open: boolean };

export const GROUP_MIN_TOOLS = 3;

export function timelineNodes(items: readonly CodingTimelineItem[], options: { live: boolean; dropTrailingMessage: boolean }): TimelineNode[] {
  let list = [...items];
  if (options.dropTrailingMessage) {
    while (list.length > 0 && list[list.length - 1]!.kind === 'message') list = list.slice(0, -1);
  }
  const nodes: TimelineNode[] = [];
  let run: Array<ToolItem | ThoughtItem> = [];
  const flush = (): void => {
    // 组的首尾不留思考（开头的思考单独显示在组前，结尾的在组后）
    const firstTool = run.findIndex((item) => item.kind === 'tool');
    const lastTool = run.length - 1 - [...run].reverse().findIndex((item) => item.kind === 'tool');
    const tools = run.filter((item): item is ToolItem => item.kind === 'tool');
    if (tools.length >= GROUP_MIN_TOOLS) {
      for (const item of run.slice(0, firstTool)) nodes.push({ kind: 'item', item });
      const body = run.slice(firstTool, lastTool + 1);
      nodes.push({ kind: 'group', id: `g:${body[0]!.id}`, items: body, tools, open: tools.some((tool) => tool.status === 'running' || tool.status === 'pending' || tool.status === 'failed') });
      for (const item of run.slice(lastTool + 1)) nodes.push({ kind: 'item', item });
    } else for (const item of run) nodes.push({ kind: 'item', item });
    run = [];
  };
  for (const item of list) {
    if (item.kind === 'tool' || item.kind === 'thought') run.push(item);
    else {
      flush();
      nodes.push({ kind: 'item', item });
    }
  }
  flush();
  if (options.live) {
    // 正在跑：最后一组（后面最多跟着思考）展开
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
      const node = nodes[index]!;
      if (node.kind === 'group') {
        nodes[index] = { ...node, open: true };
        break;
      }
      if (node.item.kind !== 'thought') break;
    }
  }
  return nodes;
}

/** 一组工具调用按类别计数（命令 / 文件 / 搜索…），顺序固定。 */
export type ToolCountKey = Exclude<CodingToolKind, 'edit' | 'read'> | 'file';

export function toolCounts(tools: readonly ToolItem[]): Array<[ToolCountKey, number]> {
  const counts = new Map<ToolCountKey, number>();
  for (const tool of tools) {
    const key = tool.toolKind === 'edit' || tool.toolKind === 'read' ? 'file' : tool.toolKind;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const order: ToolCountKey[] = ['execute', 'file', 'search', 'fetch', 'ask', 'think', 'other'];
  return order.filter((key) => counts.has(key)).map((key) => [key, counts.get(key)!]);
}

/** 工具行的主文字：命令取第一行；路径只留最后两级（完整的放提示里）。 */
export function toolTarget(tool: ToolItem): { text: string; full: string } {
  const full = (tool.input ?? tool.title).trim();
  if (tool.toolKind === 'edit' || tool.toolKind === 'read') {
    const path = tool.diff?.path ?? full;
    const parts = path.split(/[\\/]/).filter((part) => part !== '');
    return { text: parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : path, full: path };
  }
  const firstLine = full.split('\n')[0] ?? '';
  return { text: full.includes('\n') ? `${firstLine} …` : firstLine, full };
}
