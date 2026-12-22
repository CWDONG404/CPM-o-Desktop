/**
 * 「既是界面展示文案、又会进模型输入」那批串的守卫（台账见 docs/model-visible-text.md）。
 *
 * 这类串最危险的地方是：改了它前台不会报错、类型不会红、人也看不出来，只有模型拿到的东西悄悄变了。
 * 0.2.60 就吃过一次（`0e9cb217` 为后台网关兼容删掉 `WEB_SEARCH_TOOL_DEFINITION` 的 `strict: true`，
 * 而这同一个常量被交互桥放进了前台工具面，等于顺带改了 MiniCPM-o 5.5 `session.init` 的 `system.tools`，
 * 见 docs/multiplatform.md 0.2.60 章「`c0bc7b4e`」）。
 *
 * 所以这里钉的是**耦合本身**（「这个串会流到模型输入里」「这两份共用同一个来源」），不是文案内容：
 * 改文案不该让这些用例变红，拆掉链路才该。每条用例的注释里写了它防的是哪种改法；
 * 要新增 / 修改这类串，先读台账的自查清单。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { AgentCliStatus, AgentRunList, SessionRuntimeContext, ToolDefinition } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import { ExecutorService } from '../src/services/executor';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as canvasPlugin from '../src/plugins/canvas';
import * as agentRunnerPlugin from '../src/plugins/agent-runner';
import { createCanvasTools } from '../src/plugins/canvas';
import { AGENT_DRIVERS, AGENT_DRIVER_IDS } from '../src/plugins/agent-runner/drivers';
import { createAgentRunnerGateway } from '../src/plugins/agent-runner/gateway';
import { formatAgentStatus } from '../src/plugins/agent-runner/status-report';
import { createAgentStatusTool, createScanLocalAgentsTool } from '../src/plugins/brain/agent-tools';
import { createRunAgentTool } from '../src/plugins/brain/tools';
import { WEB_SEARCH_TOOL_DEFINITION, WEB_SEARCH_TOOL_DEFINITION_RELAXED, createWebSearchTool, type WebSearchChain } from '../src/plugins/brain/center-tools';
import { PIPE_IGNORE_ACK, TASK_CANCELLED_BACKFILL_NOTICE } from '../src/plugins/brain';
import { DEFAULT_DELEGATION_CONTRACT } from '../src/plugins/interaction-bridge/prompts';
import { DEFAULT_DELEGATION_CONTRACT_EN, FOREGROUND_DELEGATION_PROTOCOL_EN } from '../src/plugins/interaction-bridge/prompts-en';
import { CODING_FOREGROUND_PROMPT, CODING_FOREGROUND_PROMPT_EN } from '../src/plugins/coding-agent/foreground-prompt';
import { CJK, CJK_MARKER_WHITELIST, createLocaleHarness } from './prompt-locale-harness';

const contexts: Context[] = [];
const tmpRoots: string[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const RUNTIME: SessionRuntimeContext = {
  sessionId: 'sess_model_visible',
  timezone: 'Asia/Shanghai',
  locale: 'zh-CN',
  utcOffsetMinutes: 480,
  sessionStartedAt: '2026-09-14T06:11:00.000Z',
  currentTimeIso: '2026-09-14T06:11:03.500Z',
  enabledTools: [],
};

// ─── 1. 前台 O5 与后台 Brain 共用的工具定义常量（0.2.60 事故本体） ───

describe('共用的 *_TOOL_DEFINITION 常量：改它就等于同时改了前台 session.init', () => {
  it('前台工具面里的 web_search 就是后台那份常量本身（拆开共用 / 换成放宽版都会红）', async () => {
    const ctx = await createLocaleHarness(contexts);
    const composed = ctx.interactionBridge.composeForegroundPrompt(RUNTIME);
    const foreground = composed.toolDefinitions.find((tool: ToolDefinition) => tool.function.name === 'web_search');
    expect(foreground, 'web_search 不在前台工具面里了？台账第 1 条要改').toBeDefined();
    // 耦合：发给 O5 的那份 == brain/center-tools.ts 的常量。改那个常量 = 改前台 system.tools。
    expect(foreground).toEqual(WEB_SEARCH_TOOL_DEFINITION);
  });

  it('前台那份必须带 strict（MiniCPM-o 5.5 按带 strict 的训练侧 tool_description 训的；0.2.60 删掉过一次）', async () => {
    const ctx = await createLocaleHarness(contexts);
    const composed = ctx.interactionBridge.composeForegroundPrompt(RUNTIME);
    const foreground = composed.toolDefinitions.find((tool: ToolDefinition) => tool.function.name === 'web_search')!;
    expect(foreground.function).toHaveProperty('strict', true);
  });

  it('后台走放宽版：不带 strict，但 description / parameters 与前台那份同一个来源（不会各自漂移）', () => {
    const chain = { configuredProviders: () => [], describe: () => '', search: async () => [] } as unknown as WebSearchChain;
    // 耦合：后台 BrainTool 用的是派生出来的放宽版，不是前台那份。
    expect(createWebSearchTool(chain).definition).toBe(WEB_SEARCH_TOOL_DEFINITION_RELAXED);
    // 放宽版只去掉 strict（网关兼容），别的字段必须是同一个对象 / 同一段文字，不能抄一份。
    expect('strict' in WEB_SEARCH_TOOL_DEFINITION_RELAXED.function).toBe(false);
    expect(WEB_SEARCH_TOOL_DEFINITION_RELAXED.function.parameters).toBe(WEB_SEARCH_TOOL_DEFINITION.function.parameters);
    expect(WEB_SEARCH_TOOL_DEFINITION_RELAXED.function.description).toBe(WEB_SEARCH_TOOL_DEFINITION.function.description);
    expect(WEB_SEARCH_TOOL_DEFINITION_RELAXED.function.name).toBe(WEB_SEARCH_TOOL_DEFINITION.function.name);
  });
});

// ─── 2. 用户自己起的画布收藏模板名 → show_canvas 的 description ───

async function createCanvasCtx(): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(canvasPlugin);
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

const BAR_DATA = { points: [{ label: 'Q1', value: 12 }] };

describe('画布收藏模板名：用户起的名字逐字进 show_canvas 的 description', () => {
  it('收藏一次，模板名就出现在工具描述里；再收藏一个，同一个 getter 重读能看到新的（每轮现算）', async () => {
    const ctx = await createCanvasCtx();
    const showTool = createCanvasTools(ctx.canvas).find((tool) => tool.definition.function.name === 'show_canvas')!;
    const before = showTool.definition.function.description ?? '';

    // 名字由用户在界面上起，这里用带标点的任意串，证明是**原样**拼进去的，不做转义也不做裁剪。
    const first = '守卫用-模板甲（勿删）';
    ctx.canvas.show({ template: 'bar', title: '守卫用画布甲', data: BAR_DATA }, { taskId: 't1' });
    ctx.canvas.favorite(undefined, first);
    const afterFirst = showTool.definition.function.description ?? '';
    expect(before).not.toContain(first);
    expect(afterFirst, 'show_canvas 的描述不再内嵌收藏模板名？台账第 2 条要改').toContain(first);

    const second = '守卫用-模板乙';
    ctx.canvas.show({ template: 'bar', title: '守卫用画布乙', data: BAR_DATA }, { taskId: 't1' });
    ctx.canvas.favorite(undefined, second);
    const afterSecond = showTool.definition.function.description ?? '';
    // definition 是 getter、每轮 chat 现算：库里新增的名字不用重建工具就能进下一轮模型输入。
    expect(afterSecond).toContain(second);
    expect(afterSecond).toContain(first);
  });
});

// ─── 3. 用户自定义的子智能体档位名 → 三个工具的 description ───

async function createRunnerCtx(profiles: Record<string, unknown>): Promise<Context> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-model-visible-'));
  tmpRoots.push(root);
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(ExecutorService, { workspacesRoot: path.join(root, 'ws') });
  ctx.plugin(configCenterPlugin);
  ctx.plugin(agentRunnerPlugin);
  await ctx.start();
  contexts.push(ctx);
  ctx.configCenter.set('agent-runner', 'profiles', profiles);
  return ctx;
}

/** 用户在「能力」页 › 子智能体 › 设置（档位覆盖）里新增的一档，名字随他起。 */
const CUSTOM_PROFILE = 'guard-custom-agent';

describe('子智能体档位名：用户自己起的名字进 run_agent / agent_status / scan_local_agents 的 description', () => {
  it('三处工具描述都带上这个名字（任何一处断了耦合都会红）', async () => {
    const ctx = await createRunnerCtx({ [CUSTOM_PROFILE]: { driver: 'generic', binPath: '/nonexistent/guard-agent' } });

    const statusDescription = describedProfileParam(createAgentStatusTool(ctx).definition);
    expect(statusDescription, 'agent_status 的 profile 参数不再列现有档位？台账第 3 条要改').toContain(CUSTOM_PROFILE);

    const scanDescription = describedProfileParam(createScanLocalAgentsTool(ctx).definition);
    expect(scanDescription, 'scan_local_agents 的 profile 参数不再列现有档位？台账第 3 条要改').toContain(CUSTOM_PROFILE);

    const runAgent = createRunAgentTool(ctx).definition;
    // run_agent 两处：描述里的「可用档位：…」和 profile 参数的 enum（enum 值直接是模型要照抄的档位名）。
    expect(runAgent.function.description ?? '', 'run_agent 的描述不再列可用档位？台账第 3 条要改').toContain(CUSTOM_PROFILE);
    expect(profileParam(runAgent).enum ?? [], 'run_agent 的 profile 参数不再给 enum？台账第 3 条要改').toContain(CUSTOM_PROFILE);
  });
});

function profileParam(definition: ToolDefinition): { description?: string; enum?: string[] } {
  const properties = (definition.function.parameters as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
  return (properties.profile ?? {}) as { description?: string; enum?: string[] };
}

function describedProfileParam(definition: ToolDefinition): string {
  return profileParam(definition).description ?? '';
}

// ─── 4. 驱动的 label / installHint：设置页展示文案，同时是 agent_status 的工具结果 ───

describe('子智能体驱动的 label / installHint：界面文案同时流进 agent_status 的工具结果', () => {
  it('每个驱动的 label / installHint 原样落进档位状态（drivers → AgentCliStatus）', async () => {
    const ctx = await createRunnerCtx({});
    const statuses = createAgentRunnerGateway(ctx.agentRunner!).list();
    expect(statuses.length).toBeGreaterThan(0);
    let plain = 0;
    for (const status of statuses) {
      const driver = AGENT_DRIVERS[status.driver as (typeof AGENT_DRIVER_IDS)[number]];
      expect(driver, `未知驱动 ${status.driver}`).toBeDefined();
      expect(status.label, status.name).toBe(driver!.label);
      // 经 ACP 适配器的档位（claude / codex 的 acp 模式）另给一句适配器口径的提示，且随本机有没有缓存而变 —— 跳过。
      if (status.viaNpx) continue;
      plain += 1;
      // 耦合：状态里的安装提示就是驱动常量那一份，不是另抄的。
      expect(status.installHint, status.name).toBe(driver!.installHint);
    }
    expect(plain, '没有一个走普通分支的档位了？这条用例失去意义').toBeGreaterThan(0);
  });

  it('档位找不到可执行文件时，installHint 与 label 逐字出现在 agent_status 的结果正文里', () => {
    for (const id of AGENT_DRIVER_IDS) {
      const driver = AGENT_DRIVERS[id];
      const status = notFoundStatus(id, driver.label, driver.installHint);
      const spoken = formatAgentStatus([{ status, cliFound: false, running: 0, queued: 0 }], EMPTY_RUNS, { scope: 'all' });
      // 耦合：这段「怎么装」的提示是写给用户看的，但它走的是工具结果 → 模型 → 口播这条路。
      expect(spoken, id).toContain(driver.installHint);
      expect(spoken, id).toContain(driver.label);
    }
  });
});

const EMPTY_RUNS: AgentRunList = { active: [], recent: [], maxConcurrent: 1 };

/** 一个「已启用、但本机找不到可执行文件」的档位状态（installHint 正是在这种时候喂给模型的）。 */
function notFoundStatus(name: string, label: string, installHint: string): AgentCliStatus {
  return {
    name,
    driver: name,
    label,
    enabled: true,
    builtin: true,
    isDefault: false,
    binPath: '/x',
    mode: 'acp',
    modeExplicit: false,
    approvals: true,
    questions: 'acp',
    modeSummary: '',
    viaNpx: false,
    found: false,
    installHint,
  } as AgentCliStatus;
}

// ─── 5. 故意保持中文的协议标记：翻译了就断协议 ───

/** 运行时真的会按这两个字面量回填 / 识别；提示词里引用的必须是同一串原文。 */
const PROTOCOL_MARKERS = [
  { name: 'PIPE_IGNORE_ACK', value: PIPE_IGNORE_ACK },
  { name: 'TASK_CANCELLED_BACKFILL_NOTICE', value: TASK_CANCELLED_BACKFILL_NOTICE },
];

describe('协议标记（【忽略】/ 后台任务已取消。）：不许翻译', () => {
  it('两个标记仍是中文原文，并且被前台多语种测试的 CJK 白名单认领', () => {
    for (const marker of PROTOCOL_MARKERS) {
      expect(CJK.test(marker.value), `${marker.name} 不再是中文原文——翻译它会让提示词与回填对不上`).toBe(true);
      // 白名单是「英文描述里只允许出现这些 CJK」的唯一出口：标记换了字面量就得同步换白名单，否则英文会话整片红。
      expect(CJK_MARKER_WHITELIST.some((allowed) => allowed.includes(marker.value)), `${marker.name} 不在 CJK_MARKER_WHITELIST 里`).toBe(true);
    }
  });

  it('中文与英文的委派纪律 / 协议段引用的都是这两个常量的原文（英文段也不翻译）', () => {
    const prompts = [
      { name: 'DEFAULT_DELEGATION_CONTRACT', text: DEFAULT_DELEGATION_CONTRACT },
      { name: 'DEFAULT_DELEGATION_CONTRACT_EN', text: DEFAULT_DELEGATION_CONTRACT_EN },
      { name: 'CODING_FOREGROUND_PROMPT', text: CODING_FOREGROUND_PROMPT },
      { name: 'CODING_FOREGROUND_PROMPT_EN', text: CODING_FOREGROUND_PROMPT_EN },
    ];
    for (const prompt of prompts) {
      for (const marker of PROTOCOL_MARKERS) {
        expect(prompt.text.includes(marker.value), `${prompt.name} 里没有 ${marker.name} 的原文`).toBe(true);
      }
    }
    // 固定委派协议只讲【忽略】，不讲取消文案。
    expect(FOREGROUND_DELEGATION_PROTOCOL_EN.includes(PIPE_IGNORE_ACK)).toBe(true);
  });
});
