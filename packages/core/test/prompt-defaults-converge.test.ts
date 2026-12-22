/**
 * 默认提示词收敛（services/prompt-defaults.ts，ConfigurablePlugin 注册期每次启动都跑）：
 * 库里的 brain.systemPrompt / interaction.taskPrompt / interaction.delegationContract 整段还是某个历史默认原文
 * （@cpmo/protocol isHistoricalDefault）时换成当前默认——
 * - 不论 version：种子行（v1）和设置页写过的（v>1）都换；version +1、旧值补进配置历史（设置页「历史」可恢复）、每键一行 info 日志
 *   （不打印提示词原文）；brain.config 立即是新值；
 * - 不动：自定义值（旧默认上改一个字也算）、当前默认、非字符串脏值、配置文件提供的键、用户从历史里退回过的旧默认；
 * - 收敛内部出错只打日志，不拦插件装载；
 * - 幂等：重复启动不再动、不再记历史。
 * 夹具 fixtures/historical-brain-system-prompts.json = git 历史里 0.2.10 / 0.2.12 两版默认原文。
 * 全部用内存库或 os.tmpdir() 下的临时库，绝不碰 ~/.cpm-harness。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { isHistoricalDefault, promptFingerprint } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import { ConfigService } from '../src/services/config';
import { ConfigurablePlugin } from '../src/services/configurable';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import type { LlmClient } from '../src/plugins/brain';
import { interactionConfigSpec } from '../src/plugins/interaction-bridge';
import { DEFAULT_BRAIN_SYSTEM_PROMPT } from '../src/plugins/brain/prompts';
import { DEFAULT_DELEGATION_CONTRACT, DEFAULT_TASK_PROMPT } from '../src/plugins/interaction-bridge/prompts';

const HISTORICAL = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/historical-brain-system-prompts.json'), 'utf8')) as Record<
  '0.2.10' | '0.2.12',
  { fingerprint: string; text: string }
>;
const V0210 = HISTORICAL['0.2.10'].text;
const V0212 = HISTORICAL['0.2.12'].text;
/** 2026-09-01 初版前台任务提示词（interaction.taskPrompt 的第一版默认）。 */
const FIRST_TASK_PROMPT = '你是桌面语音助手。用户说话时倾听；遇到需要查询/计算/联网的请求，调用 delegate_task 委派给后台，结果回填后用一句话口播结论。';
const CUSTOM_CONTRACT = '委派纪律（自定义）：简单的事前台自己答；发出 delegate_task 后先垫场一句。';

/** 不会被调用的假模型（本文件只测配置收敛，不跑任务）。 */
const idleLlm: LlmClient = { chat: async () => ({ content: '好的', toolCalls: [] }) };

/** interaction 配置面的探针：和真插件走同一个 ConfigurablePlugin 构造期（不装整个交互桥）。 */
class InteractionProbe extends ConfigurablePlugin<typeof interactionConfigSpec.schema> {
  constructor(ctx: Context) {
    super(ctx, interactionConfigSpec);
  }
}

interface Row {
  field: string;
  value?: unknown;
  /** 直接写进 value_json 的原文（造非字符串的脏值用；给了就不用 value）。 */
  raw?: string;
  version: number;
  /** 写进 config_history 的历史行（[版本, 值]，按给的顺序插入）。 */
  history?: Array<[number, unknown]>;
}

interface OpenOptions {
  dbPath?: string;
  /** config-center 装载前直接写进库的行（模拟老库）。 */
  rows?: Row[];
  configFile?: string;
  /** 只装 brain（不建 interaction 探针）。 */
  brainOnly?: boolean;
}

const contexts: Context[] = [];
const tmpDirs: string[] = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function split(field: string): [string, string] {
  return field.split('.') as [string, string];
}

async function open(options: OpenOptions = {}): Promise<Context> {
  const ctx = new Context();
  if (options.configFile !== undefined) ctx.configFile = options.configFile;
  ctx.plugin(SqliteService, { path: options.dbPath ?? MEMORY_DB });
  ctx.plugin(AgentBusService);
  await ctx.start();
  for (const row of options.rows ?? []) {
    const [namespace, key] = split(row.field);
    ctx.sqlite.db
      .prepare('INSERT INTO configs (namespace, key, value_json, version, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(namespace, key, row.raw ?? JSON.stringify(row.value), row.version, 1_790_000_000_000);
    for (const [version, value] of row.history ?? []) {
      ctx.sqlite.db
        .prepare('INSERT INTO config_history (namespace, key, value_json, version, changed_at) VALUES (?, ?, ?, ?, ?)')
        .run(namespace, key, JSON.stringify(value), version, 1_790_000_000_000 + version);
    }
  }
  ctx.plugin(configCenterPlugin);
  await tick();
  ctx.plugin(brainPlugin, { llm: idleLlm });
  await tick();
  if (!ctx.brain) throw new Error('brain plugin failed to load');
  if (options.brainOnly !== true) new InteractionProbe(ctx);
  contexts.push(ctx);
  return ctx;
}

async function stop(ctx: Context): Promise<void> {
  const index = contexts.indexOf(ctx);
  if (index >= 0) contexts.splice(index, 1);
  await ctx.stop();
  await sleep(5);
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  await sleep(5);
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const dbRow = (ctx: Context, field: string) => {
  const [namespace, key] = split(field);
  return { value: ctx.configCenter.getDb(namespace, key), version: ctx.configCenter.dbVersion(namespace, key) };
};

const historyOf = (ctx: Context, field: string) => {
  const [namespace, key] = split(field);
  return ctx.configCenter
    .history(namespace)
    .filter((entry) => entry.key === key)
    .map((entry) => [entry.version, entry.value]);
};

/** 收敛打的日志行（console.info 里以 [config] 开头、提到提示词收敛的）。 */
const convergeLogs = (info: ReturnType<typeof vi.spyOn>) =>
  info.mock.calls.map(([message]) => String(message)).filter((line) => line.startsWith('[config]') && line.includes('默认'));

describe('默认提示词收敛 · 夹具', () => {
  it('夹具就是指纹表里登记的 0.2.10 / 0.2.12 两版后台默认原文，且都不是当前默认', () => {
    expect(promptFingerprint(V0210)).toBe(HISTORICAL['0.2.10'].fingerprint);
    expect(promptFingerprint(V0212)).toBe(HISTORICAL['0.2.12'].fingerprint);
    expect(isHistoricalDefault(V0210, 'brain.systemPrompt')).toBe(true);
    expect(isHistoricalDefault(V0212, 'brain.systemPrompt')).toBe(true);
    expect(isHistoricalDefault(FIRST_TASK_PROMPT, 'interaction.taskPrompt')).toBe(true);
    expect(V0210).not.toBe(DEFAULT_BRAIN_SYSTEM_PROMPT);
    expect(V0212).not.toBe(DEFAULT_BRAIN_SYSTEM_PROMPT);
  });
});

describe('默认提示词收敛 · 历史默认 → 当前默认', () => {
  it('用户真库形态（v3 = 0.2.10 默认，历史里 v2 = 0.2.12 默认、v3 = 0.2.10 默认）→ 当前默认 v4，旧值都在历史里，brain.config 立即是新值', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const ctx = await open({
      rows: [
        { field: 'brain.systemPrompt', value: V0210, version: 3, history: [[2, V0212], [3, V0210]] },
        { field: 'interaction.taskPrompt', value: DEFAULT_TASK_PROMPT, version: 1 },
        { field: 'interaction.delegationContract', value: DEFAULT_DELEGATION_CONTRACT, version: 1 },
      ],
    });
    expect(dbRow(ctx, 'brain.systemPrompt')).toEqual({ value: DEFAULT_BRAIN_SYSTEM_PROMPT, version: 4 });
    expect(historyOf(ctx, 'brain.systemPrompt')).toEqual([
      [4, DEFAULT_BRAIN_SYSTEM_PROMPT],
      [3, V0210],
      [2, V0212],
    ]);
    expect(ctx.brain.config.systemPrompt).toBe(DEFAULT_BRAIN_SYSTEM_PROMPT);
    const logs = convergeLogs(info);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('brain.systemPrompt');
    expect(logs[0]).toContain('3 → 4');
    expect(logs[0]).toContain(HISTORICAL['0.2.10'].fingerprint);
    // 日志只说键、版本号和原因，不带提示词原文
    expect(logs[0]).not.toContain(V0210.slice(0, 20));
    expect(logs[0]).not.toContain(DEFAULT_BRAIN_SYSTEM_PROMPT.slice(0, 20));
  });

  it('从没改过的种子行（v1 = 0.2.10 默认、无历史）→ v2；种子旧值按原版本号补进历史', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const ctx = await open({ rows: [{ field: 'brain.systemPrompt', value: V0210, version: 1 }] });
    expect(dbRow(ctx, 'brain.systemPrompt')).toEqual({ value: DEFAULT_BRAIN_SYSTEM_PROMPT, version: 2 });
    expect(historyOf(ctx, 'brain.systemPrompt')).toEqual([
      [2, DEFAULT_BRAIN_SYSTEM_PROMPT],
      [1, V0210],
    ]);
  });

  it('空白被改动过的历史默认（换行压成空格、首尾空白）照样认出来；旧值原样进历史', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const squashed = `  ${V0212.replace(/\n+/g, ' ')}\n`;
    const ctx = await open({ rows: [{ field: 'brain.systemPrompt', value: squashed, version: 2, history: [[2, squashed]] }] });
    expect(dbRow(ctx, 'brain.systemPrompt')).toEqual({ value: DEFAULT_BRAIN_SYSTEM_PROMPT, version: 3 });
    expect(historyOf(ctx, 'brain.systemPrompt')).toEqual([
      [3, DEFAULT_BRAIN_SYSTEM_PROMPT],
      [2, squashed],
    ]);
  });

  it('interaction 两段逐键判：taskPrompt 是初版默认 → 换新；delegationContract 自定义 → 不动', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const ctx = await open({
      rows: [
        { field: 'interaction.taskPrompt', value: FIRST_TASK_PROMPT, version: 1 },
        { field: 'interaction.delegationContract', value: CUSTOM_CONTRACT, version: 2, history: [[2, CUSTOM_CONTRACT]] },
      ],
    });
    expect(dbRow(ctx, 'interaction.taskPrompt')).toEqual({ value: DEFAULT_TASK_PROMPT, version: 2 });
    expect(historyOf(ctx, 'interaction.taskPrompt')).toEqual([
      [2, DEFAULT_TASK_PROMPT],
      [1, FIRST_TASK_PROMPT],
    ]);
    expect(dbRow(ctx, 'interaction.delegationContract')).toEqual({ value: CUSTOM_CONTRACT, version: 2 });
    expect(historyOf(ctx, 'interaction.delegationContract')).toEqual([[2, CUSTOM_CONTRACT]]);
    expect(convergeLogs(info).map((line) => line.split('：')[0])).toEqual(['[config] interaction.taskPrompt']);
  });
});

describe('默认提示词收敛 · 不动的值', () => {
  it('自定义值（在 0.2.10 默认上改了一个字）不动：值、版本、历史都不变，不打日志', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const edited = V0210.replace('后台管家模型', '后台管家');
    expect(edited).not.toBe(V0210);
    const ctx = await open({ rows: [{ field: 'brain.systemPrompt', value: edited, version: 2, history: [[2, edited]] }] });
    expect(dbRow(ctx, 'brain.systemPrompt')).toEqual({ value: edited, version: 2 });
    expect(historyOf(ctx, 'brain.systemPrompt')).toEqual([[2, edited]]);
    expect(ctx.brain.config.systemPrompt).toBe(edited);
    expect(convergeLogs(info)).toEqual([]);
  });

  it('已是当前默认的不动（种子行 v1 与设置页写过的 v5 都一样）', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const ctx = await open({
      rows: [
        { field: 'brain.systemPrompt', value: DEFAULT_BRAIN_SYSTEM_PROMPT, version: 1 },
        { field: 'interaction.taskPrompt', value: DEFAULT_TASK_PROMPT, version: 5, history: [[5, DEFAULT_TASK_PROMPT]] },
      ],
    });
    expect(dbRow(ctx, 'brain.systemPrompt')).toEqual({ value: DEFAULT_BRAIN_SYSTEM_PROMPT, version: 1 });
    expect(historyOf(ctx, 'brain.systemPrompt')).toEqual([]);
    expect(dbRow(ctx, 'interaction.taskPrompt')).toEqual({ value: DEFAULT_TASK_PROMPT, version: 5 });
    expect(convergeLogs(info)).toEqual([]);
  });

  it('配置文件写了该键：库里的旧默认行不动，生效值仍是文件的（文件里写的是旧默认也不动）', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const configFile = path.join(tempDir('cpm-prompt-converge-file-'), 'config.json');
    fs.writeFileSync(configFile, JSON.stringify({ brain: { systemPrompt: V0212 }, interaction: { taskPrompt: '文件里写的任务提示词' } }));
    const ctx = await open({
      configFile,
      rows: [
        { field: 'brain.systemPrompt', value: V0210, version: 1 },
        { field: 'interaction.taskPrompt', value: FIRST_TASK_PROMPT, version: 1 },
      ],
    });
    expect(dbRow(ctx, 'brain.systemPrompt')).toEqual({ value: V0210, version: 1 });
    expect(dbRow(ctx, 'interaction.taskPrompt')).toEqual({ value: FIRST_TASK_PROMPT, version: 1 });
    expect(historyOf(ctx, 'brain.systemPrompt')).toEqual([]);
    expect(historyOf(ctx, 'interaction.taskPrompt')).toEqual([]);
    expect(ctx.brain.config.systemPrompt).toBe(V0212);
    expect(ctx.configCenter.get('interaction', 'taskPrompt', '')).toBe('文件里写的任务提示词');
    expect(convergeLogs(info)).toEqual([]);
  });

  it('用户从历史里退回过旧默认（v1 0.2.10 → v2 当前默认 → v3 又回到 0.2.10）：尊重用户，不再换', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const ctx = await open({
      rows: [{ field: 'brain.systemPrompt', value: V0210, version: 3, history: [[1, V0210], [2, DEFAULT_BRAIN_SYSTEM_PROMPT], [3, V0210]] }],
    });
    expect(dbRow(ctx, 'brain.systemPrompt')).toEqual({ value: V0210, version: 3 });
    expect(ctx.brain.config.systemPrompt).toBe(V0210);
    expect(convergeLogs(info)).toEqual([]);
  });

  it('退回的判定只认「被换成另一版默认、又回到它」：自定义过再「恢复默认」到当时的默认（v2 自定义 → v3 0.2.10）照样换新', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const custom = '我自己写过的后台提示词';
    const ctx = await open({
      rows: [{ field: 'brain.systemPrompt', value: V0210, version: 3, history: [[1, V0210], [2, custom], [3, V0210]] }],
    });
    expect(dbRow(ctx, 'brain.systemPrompt')).toEqual({ value: DEFAULT_BRAIN_SYSTEM_PROMPT, version: 4 });
  });
});

describe('默认提示词收敛 · 脏数据与异常不拦启动', () => {
  it('值不是字符串（数字 / 对象 / null）：原样跳过，插件照常装载', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const ctx = await open({
      rows: [
        { field: 'brain.systemPrompt', raw: '42', version: 1 },
        { field: 'interaction.taskPrompt', raw: '{"text":"x"}', version: 2 },
        { field: 'interaction.delegationContract', raw: 'null', version: 1 },
      ],
    });
    expect(dbRow(ctx, 'brain.systemPrompt')).toEqual({ value: 42, version: 1 });
    expect(dbRow(ctx, 'interaction.taskPrompt')).toEqual({ value: { text: 'x' }, version: 2 });
    expect(dbRow(ctx, 'interaction.delegationContract')).toEqual({ value: null, version: 1 });
    expect(convergeLogs(info)).toEqual([]);
  });

  it('收敛写库抛错：只打一行日志、值不变，插件照常装载', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(ConfigService.prototype, 'migrateValue').mockImplementation(() => {
      throw new Error('disk I/O error');
    });
    const ctx = await open({ rows: [{ field: 'brain.systemPrompt', value: V0210, version: 1 }], brainOnly: true });
    expect(ctx.brain).toBeDefined();
    expect(dbRow(ctx, 'brain.systemPrompt')).toEqual({ value: V0210, version: 1 });
    const logs = convergeLogs(info);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('brain.systemPrompt');
    expect(logs[0]).toContain('不影响启动');
    expect(logs[0]).toContain('disk I/O error');
  });
});

describe('默认提示词收敛 · 幂等', () => {
  it('同一个库重复启动：第一次换新，之后不再动、不再记历史、不再打日志', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const dbPath = path.join(tempDir('cpm-prompt-converge-restart-'), 'harness.db');
    const first = await open({
      dbPath,
      rows: [
        { field: 'brain.systemPrompt', value: V0210, version: 1 },
        { field: 'interaction.taskPrompt', value: FIRST_TASK_PROMPT, version: 1 },
      ],
    });
    expect(dbRow(first, 'brain.systemPrompt')).toEqual({ value: DEFAULT_BRAIN_SYSTEM_PROMPT, version: 2 });
    expect(dbRow(first, 'interaction.taskPrompt')).toEqual({ value: DEFAULT_TASK_PROMPT, version: 2 });
    expect(convergeLogs(info)).toHaveLength(2);
    await stop(first);

    for (let round = 0; round < 2; round++) {
      info.mockClear();
      const again = await open({ dbPath });
      expect(dbRow(again, 'brain.systemPrompt')).toEqual({ value: DEFAULT_BRAIN_SYSTEM_PROMPT, version: 2 });
      expect(dbRow(again, 'interaction.taskPrompt')).toEqual({ value: DEFAULT_TASK_PROMPT, version: 2 });
      expect(historyOf(again, 'brain.systemPrompt')).toEqual([
        [2, DEFAULT_BRAIN_SYSTEM_PROMPT],
        [1, V0210],
      ]);
      expect(historyOf(again, 'interaction.taskPrompt')).toHaveLength(2);
      expect(convergeLogs(info)).toEqual([]);
      await stop(again);
    }
  });

  it('收敛后用户在设置页把旧默认改回来（set → v3）：重启后保持用户的选择', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const dbPath = path.join(tempDir('cpm-prompt-converge-restore-'), 'harness.db');
    const first = await open({ dbPath, rows: [{ field: 'brain.systemPrompt', value: V0210, version: 1 }], brainOnly: true });
    expect(dbRow(first, 'brain.systemPrompt').version).toBe(2);
    first.configCenter.set('brain', 'systemPrompt', V0210);
    expect(dbRow(first, 'brain.systemPrompt')).toEqual({ value: V0210, version: 3 });
    await stop(first);

    const again = await open({ dbPath, brainOnly: true });
    expect(dbRow(again, 'brain.systemPrompt')).toEqual({ value: V0210, version: 3 });
    expect(again.brain.config.systemPrompt).toBe(V0210);
  });
});
