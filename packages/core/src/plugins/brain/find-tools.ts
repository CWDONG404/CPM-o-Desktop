/**
 * find_tools —— 按需工具检索（brain 内建工具）。
 *
 * 为什么有它：接入的 MCP server 一多，每轮 chat 都把全部工具 schema 下发给任务模型会把上下文撑爆
 * （10-09 实测：13 个 server、115 个工具 ≈ 26 万字符 / 8 万 token，qwen 8k 上下文的任务直接 400）。
 * 解法照 Anthropic Tool Search 的口径：重工具只以「名字 + 一句描述」进索引，模型按关键词检索，命中的在本任务内激活、
 * 下一轮起才带完整 schema（BrainToolExecutor.activateFor / definitions(taskId)）。
 *
 * 检索是纯字符串匹配（名字 / 描述里含关键词，大小写不敏感，中英文都行），不调模型、不联网。
 * 没命中时把索引里最像的几条列出来（模型多半是叫法不同），不留空。
 */
import { z } from 'zod';
import type { ToolDefinition } from '@cpmo/protocol';
import type { BrainTool, BrainToolExecutor } from './tools';

export const FIND_TOOLS_TOOL_NAME = 'find_tools';
/** 一次最多激活多少个（防模型「全要」）。 */
const FIND_TOOLS_MAX_HITS = 8;
/** 没命中时列出的候选条数。 */
const FIND_TOOLS_SUGGESTIONS = 6;
/** 顺带提示的常驻工具条数（关键词命中、已在工具列表里的）。 */
const FIND_TOOLS_RESIDENT_HITS = 3;
/** 常驻工具按描述匹配时看的描述长度（比索引行长：关键词常在描述中段）。 */
const FIND_TOOLS_RESIDENT_MATCH_CHARS = 400;
/** 常驻工具提示行里的描述长度。 */
const FIND_TOOLS_RESIDENT_RENDER_CHARS = 100;

const findToolsArgsSchema = z.object({
  query: z.string().min(1).max(200),
});

export const FIND_TOOLS_TOOL_DEFINITION = {
  type: 'function',
  function: {
    name: FIND_TOOLS_TOOL_NAME,
    description:
      '按关键词查找「按需装载」的工具并在本任务内启用：外部服务（MCP server）的工具——天气、日历、翻译、浏览器自动化、' +
      '表格数据库、专业搜索等——平时不在工具列表里，只有这里能找到。先用一两个关键词（中英文都行，如 "weather"、"日历"、"translate"）找，' +
      '命中的工具下一轮起就能直接调用；要找的若已是工具列表里的常驻工具，会提示你直接调用；找不到就改关键词或用现有工具（web_search / read_web / shell）自己做。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '关键词或一句话描述要做的事（≤200 字）；多个关键词用空格分开' },
      },
      required: ['query'],
    },
  },
} as const satisfies ToolDefinition;

/** 关键词拆分：空白与常见分隔符切开，去掉太短的碎片，小写。 */
function keywordsOf(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[\s,，、;；/|]+/u)
    .map((word) => word.trim())
    .filter((word) => word.length >= 2 || /\p{Script=Han}/u.test(word));
}

/** 评分：名字命中 3 分 / 描述命中 1 分，按关键词累加；全词短语命中额外 +2。 */
function score(entry: { name: string; description: string }, query: string, keywords: string[]): number {
  const name = entry.name.toLowerCase();
  const description = entry.description.toLowerCase();
  let total = 0;
  for (const word of keywords) {
    if (name.includes(word)) total += 3;
    if (description.includes(word)) total += 1;
  }
  const phrase = query.trim().toLowerCase();
  if (phrase.length >= 2 && (name.includes(phrase) || description.includes(phrase))) total += 2;
  return total;
}

/**
 * 纯函数：在索引里找。返回命中（按分数降序、最多 maxHits 个）与候选（没命中时给的「最像的几条」）。
 */
export function searchToolIndex(
  index: ReadonlyArray<{ name: string; description: string }>,
  query: string,
  maxHits = FIND_TOOLS_MAX_HITS,
): { hits: Array<{ name: string; description: string }>; suggestions: Array<{ name: string; description: string }> } {
  const keywords = keywordsOf(query);
  const scored = index
    .map((entry) => ({ entry, score: score(entry, query, keywords) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name));
  if (scored.length > 0) return { hits: scored.slice(0, maxHits).map((item) => item.entry), suggestions: [] };
  // 没命中：按名字字母序给前几条当「目录」，模型据此换关键词
  return { hits: [], suggestions: [...index].sort((a, b) => a.name.localeCompare(b.name)).slice(0, FIND_TOOLS_SUGGESTIONS) };
}

function renderEntry(entry: { name: string; description: string }): string {
  return `- ${entry.name}：${entry.description}`;
}

/** 常驻工具提示行（描述截短：只为认路）。 */
function renderResident(entry: { name: string; description: string }): string {
  const chars = Array.from(entry.description);
  const description = chars.length <= FIND_TOOLS_RESIDENT_RENDER_CHARS ? entry.description : `${chars.slice(0, FIND_TOOLS_RESIDENT_RENDER_CHARS - 1).join('')}…`;
  return renderEntry({ name: entry.name, description });
}

/** find_tools 内建工具（执行器注入：索引与激活都在它身上）。 */
export function createFindToolsTool(executor: BrainToolExecutor): BrainTool {
  return {
    definition: FIND_TOOLS_TOOL_DEFINITION,
    availability() {
      const count = executor.deferredIndex().length;
      return count > 0
        ? { status: 'ok', detail: `索引里有 ${count} 个按需工具（MCP server 发现的工具等）` }
        : { status: 'ok', detail: '索引为空：没有按需装载的工具（接入 MCP server 后自动进索引）' };
    },
    async execute(rawArgs, context) {
      const parsed = findToolsArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return { spoken: `[参数错误] ${FIND_TOOLS_TOOL_NAME}：${parsed.error.issues[0]?.message ?? '参数不合法'}` };
      const query = parsed.data.query;
      // 常驻工具里也有能做的（如「地图 路线」→ map_search）：提示直接调用，别再在按需索引里绕
      const resident = searchToolIndex(
        executor.residentIndex(FIND_TOOLS_RESIDENT_MATCH_CHARS).filter((entry) => entry.name !== FIND_TOOLS_TOOL_NAME),
        query,
        FIND_TOOLS_RESIDENT_HITS,
      ).hits;
      const residentLines = resident.map(renderResident).join('\n');
      const residentOnly = (lead: string) => ({
        spoken: `[已在工具列表] ${lead}下面这些工具已在你的工具列表里，不用启用，直接调用：\n${residentLines}`,
      });
      const index = executor.deferredIndex();
      if (index.length === 0) {
        if (resident.length > 0) return residentOnly('');
        return { spoken: '[无按需工具] 当前没有可按需装载的工具（没有接入或启用 MCP server）。用现有工具（web_search / read_web / shell / run_agent）自己做。' };
      }
      const { hits, suggestions } = searchToolIndex(index, query);
      if (hits.length === 0) {
        if (resident.length > 0) return residentOnly(`没有按需工具匹配「${query}」。`);
        return {
          spoken:
            `[未找到] 没有工具匹配「${query}」。索引里有 ${index.length} 个按需工具，例如：\n${suggestions.map(renderEntry).join('\n')}\n` +
            '换个关键词再找（工具名多为英文），或用现有工具自己做。',
        };
      }
      const activated = executor.activateFor(context.taskId, hits.map((hit) => hit.name));
      return {
        spoken:
          `[已启用 ${activated.length} 个工具] 下一轮起可直接调用（参数见各自定义）：\n${hits.map(renderEntry).join('\n')}` +
          (index.length > hits.length ? `\n（索引里还有 ${index.length - hits.length} 个，需要别的再找）` : '') +
          (resident.length > 0 ? `\n另外这些已在你的工具列表里，可直接调用：\n${residentLines}` : ''),
      };
    },
  };
}
