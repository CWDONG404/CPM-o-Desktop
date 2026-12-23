/**
 * 前台默认提示词 / 工具定义与训练侧提示词基线 2026-10-16 版的中文 system_prompt / tool_description
 * **逐字节一致**：
 * - 夹具 fixtures/training-prompt-1016/ 是文档附件原样（system_prompt.txt 末尾的换行是文件结尾，不算提示词内容）；
 * - 场景 = 文档那份的工具面：只开 show_card / web_search / calculate / delegate_task 四个工具，运行时值照文档里那次会话。
 * 以后训练侧发新版：换夹具，跑这条测试看差在哪，再改默认值（记得把旧默认的指纹加进 HISTORICAL_DEFAULT_FINGERPRINTS）。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Context } from 'cordis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionRuntimeContext, ToolDefinition } from '@cpmo/protocol';
import { createLocaleHarness } from './prompt-locale-harness';

const DOC_DIR = path.join(__dirname, 'fixtures', 'training-prompt-1016');
const DOC_PROMPT = fs.readFileSync(path.join(DOC_DIR, 'system_prompt.txt'), 'utf8').replace(/\n$/, '');
const DOC_TOOLS = JSON.parse(fs.readFileSync(path.join(DOC_DIR, 'tool_description.json'), 'utf8')) as ToolDefinition[];

/** 文档里那次会话的运行时值。 */
const DOC_NOW = '2026-09-23T04:16:34.181Z';
const DOC_RUNTIME: SessionRuntimeContext = {
  sessionId: 'sess_88efbc7d9d36334d',
  timezone: 'Asia/Shanghai',
  locale: 'zh-CN',
  utcOffsetMinutes: 480,
  sessionStartedAt: DOC_NOW,
  currentTimeIso: DOC_NOW,
  enabledTools: [],
};

const contexts: Context[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(DOC_NOW));
});

afterEach(async () => {
  vi.useRealTimers();
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

async function docScenario(): Promise<Context> {
  const ctx = await createLocaleHarness(contexts);
  // 文档那份只有四个工具（show_card / web_search / calculate / delegate_task）：关掉其余开关
  for (const [key, value] of Object.entries({
    memoryRetrieveEnabled: false,
    openUrlEnabled: false,
    contentBlockEnabled: false,
    timeEnabled: false,
    cardEventEnabled: false,
    locationEnabled: false,
    mapSearchEnabled: false,
    liveToolUpdateEnabled: false,
    queryTaskProgressEnabled: false,
  })) ctx.configCenter.set('o5-adapter', key, value);
  return ctx;
}

describe('前台默认提示词 = 训练侧 2026-10-16 中文 system_prompt / tool_description', () => {
  it('四个工具的日常会话：最终 task 段与文档逐字节一致', async () => {
    const ctx = await docScenario();
    const composed = ctx.interactionBridge.composeForegroundPrompt(DOC_RUNTIME);
    expect(composed.enabledTools).toEqual(['show_card', 'web_search', 'calculate', 'delegate_task']);
    expect(composed.finalTaskPrompt).toBe(DOC_PROMPT);
  });

  it('工具定义与文档逐字节一致（含字段顺序、delegate_task 的 strict: null）', async () => {
    const ctx = await docScenario();
    const composed = ctx.interactionBridge.composeForegroundPrompt(DOC_RUNTIME);
    expect(JSON.stringify(composed.toolDefinitions)).toBe(JSON.stringify(DOC_TOOLS));
  });

  it('真正下发的 session.init：system.tools 与文档一致、task 段即最终提示词', async () => {
    const ctx = await docScenario();
    const composed = ctx.interactionBridge.composeForegroundPrompt(DOC_RUNTIME);
    const init = ctx.o5.buildInit({ taskPrompt: composed.finalTaskPrompt, tools: composed.toolDefinitions, forcedToolNames: composed.forcedTools });
    expect(JSON.stringify(init.system.tools)).toBe(JSON.stringify(DOC_TOOLS));
    const task = init.system.segments.at(-1);
    expect(task).toEqual({ kind: 'text', text: DOC_PROMPT });
  });

  it('show_card 承接内容卡片打开时才带 tool_call_id（默认不带）', async () => {
    const ctx = await docScenario();
    const showCard = (composed: { toolDefinitions: ToolDefinition[] }) => composed.toolDefinitions.find((tool) => tool.function.name === 'show_card');
    const plain = showCard(ctx.interactionBridge.composeForegroundPrompt(DOC_RUNTIME));
    expect(Object.keys((plain?.function.parameters as { properties: object }).properties)).toEqual(['card']);
    ctx.configCenter.set('o5-adapter', 'contentBlockEnabled', true);
    const withBlock = showCard(ctx.interactionBridge.composeForegroundPrompt(DOC_RUNTIME));
    expect(Object.keys((withBlock?.function.parameters as { properties: object }).properties)).toEqual(['card', 'tool_call_id']);
    expect(withBlock?.function.description).toContain('已备好内容卡片');
  });
});
