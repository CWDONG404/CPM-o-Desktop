/**
 * 就绪体检「提示词可能已过期」（prompt-freshness）：
 * - 存着的提示词写死了某次会话的运行时上下文（[会话运行时上下文] 块 / session_id=sess_ / current_time_iso=），
 *   或引用了当前工具表里没有的已下线工具（serp_search 等）→ warn「建议恢复默认」，带 prompts 明细与跳到该设置项的入口；
 * - 只提醒不改值；等于默认值的不算；新版默认提示词在正文里提到块名不算；已下线工具又回到工具表（同名 MCP 工具）不算；
 * - 整段就是历史上某个默认文本（空白归一后逐字相同）→ legacy-rule「legacy-default」；规则与 sqlite v28 迁移同源（@cpmo/protocol）；
 * - 当前三个默认提示词本身一律不命中（防以后改默认值时误报）。
 */
import { describe, expect, it } from 'vitest';
import type { ConfigFieldDescriptor, ConfigGateway, ConfigNamespaceDescriptor } from '@cpmo/protocol';
import { brainConfigSpec, interactionConfigSpec } from '@cpmo/core';
import { RETIRED_TOOL_NAMES, runPrecheck, stalePromptReasons, type HealthPrecheckItem } from '../src/routes-health';

interface PromptField {
  value: string;
  defaultValue?: string;
  source?: 'file' | 'db' | 'default';
}

function gateway(fields: Record<string, PromptField>): ConfigGateway {
  const namespaces = new Map<string, ConfigFieldDescriptor[]>();
  for (const [id, spec] of Object.entries(fields)) {
    const [namespace, key] = id.split('.') as [string, string];
    const list = namespaces.get(namespace) ?? [];
    list.push({
      key,
      kind: 'string',
      value: spec.value,
      defaultValue: spec.defaultValue ?? '默认提示词',
      ...(spec.source !== undefined ? { source: spec.source } : {}),
      uiHint: { label: key, tier: 'common' },
    } as ConfigFieldDescriptor);
    namespaces.set(namespace, list);
  }
  const all: ConfigNamespaceDescriptor[] = [...namespaces].map(([namespace, list]) => ({ namespace, label: namespace, version: 2, fields: list }));
  return {
    describeAll: () => all,
    describe: (namespace: string) => all.find((entry) => entry.namespace === namespace),
  } as unknown as ConfigGateway;
}

function freshness(config: ConfigGateway, toolNames: string[] = [], lang: 'zh' | 'en' = 'zh'): HealthPrecheckItem {
  const item = runPrecheck({ config, env: {}, dbFile: '/tmp/none/harness.db', dataDir: '/tmp', toolNames: () => toolNames }, lang).find(
    (entry) => entry.key === 'prompt-freshness',
  );
  if (item === undefined) throw new Error('missing prompt-freshness');
  return item;
}

/** 用户实库里存着的提示词形状（节选；换行被压成了空格）。 */
const USER_BRAIN_PROMPT =
  '你是后台管家模型（后台的唯一执行者）：多步推理、调用工具……联网搜索用 serp_search 或 web_search；时间/定时：取当前时间或按时干活用 cron_schedule。' +
  '  [会话运行时上下文] session_id=sess_00000000 timezone=Asia/Shanghai locale=zh-CN utc_offset=+08:00 ' +
  'session_started_at=2026-09-14T06:11:00.000Z current_time_iso=2026-09-14T06:11:05.200Z';
const USER_TASK_PROMPT =
  '你是前台语音助手（秘书）……需要停止或查询时调用 delegation_control。  [会话运行时上下文] session_id=sess_00000000 current_time_iso=2026-09-14T06:11:03.500Z';
const CURRENT_TOOLS = ['delegate_task', 'show_card', 'web_search', 'cron_schedule', 'get_current_time', 'ask_user', 'todo_list'];

describe('stalePromptReasons', () => {
  it('写死的运行时上下文（块标题单独成行 / 标题后紧跟 key=value / session_id=sess_ / current_time_iso=）都算', () => {
    const none = new Set<string>();
    expect(stalePromptReasons('正文\n[会话运行时上下文]\nsession_id=abc', none)).toEqual([{ kind: 'runtime-context' }]);
    expect(stalePromptReasons('正文 [会话运行时上下文] timezone=Asia/Shanghai', none)).toEqual([{ kind: 'runtime-context' }]);
    expect(stalePromptReasons('记住 session_id=sess_1234abcd', none)).toEqual([{ kind: 'runtime-context' }]);
    expect(stalePromptReasons('现在是 current_time_iso=2026-09-14T06:11:05Z', none)).toEqual([{ kind: 'runtime-context' }]);
  });

  it('只是在正文里提到块名、或用 {{current_time_iso}} 模板变量，不算', () => {
    const none = new Set<string>();
    expect(stalePromptReasons('当前日期、时间和时区见任务正文末尾的[会话运行时上下文]（如有），不要为了取时间去建定时任务', none)).toEqual([]);
    expect(stalePromptReasons('现在是 {{current_time_iso}}，会话 {{session_id}}', none)).toEqual([]);
  });

  it('已下线的工具：整词匹配；又回到当前工具表（同名 MCP / 动态工具）就不算', () => {
    expect(stalePromptReasons('用 serp_search 搜', new Set())).toEqual([{ kind: 'retired-tool', tools: ['serp_search'] }]);
    expect(stalePromptReasons('用 my_serp_search_helper 搜', new Set())).toEqual([]);
    expect(stalePromptReasons('用 serp_search 搜', new Set(['serp_search']))).toEqual([]);
    expect(RETIRED_TOOL_NAMES).toContain('serp_search');
  });

  it('沿用旧版默认里已改掉的规则：「客观事实一律委派后台」「取当前时间用 cron_schedule」', () => {
    const none = new Set<string>();
    expect(stalePromptReasons('委派纪律：1) 客观事实、数字、日期、需要查询或计算的内容一律委派后台，哪怕你以为自己知道；', none)).toEqual([
      { kind: 'legacy-rule', rules: ['delegate-all-facts'] },
    ]);
    expect(stalePromptReasons('- 时间/定时：取当前时间或按时干活用 cron_schedule；', none)).toEqual([{ kind: 'legacy-rule', rules: ['cron-for-time'] }]);
    expect(stalePromptReasons('按时提醒用 cron_schedule 建定时任务', none)).toEqual([]);
  });

  it('整段就是历史上某个默认文本（空白归一后逐字相同）：legacy-default；按字段比，别的字段的旧默认不算', () => {
    const none = new Set<string>();
    // 2026-09-01 初版前台任务提示词（换行、首尾空白不影响）
    const firstTaskPrompt = '你是桌面语音助手。用户说话时倾听；遇到需要查询/计算/联网的请求，调用 delegate_task 委派给后台，结果回填后用一句话口播结论。';
    expect(stalePromptReasons(`  ${firstTaskPrompt}\n`, none, 'interaction.taskPrompt')).toEqual([{ kind: 'legacy-rule', rules: ['legacy-default'] }]);
    expect(stalePromptReasons(firstTaskPrompt, none, 'brain.systemPrompt')).toEqual([]);
    expect(stalePromptReasons(firstTaskPrompt, none)).toEqual([{ kind: 'legacy-rule', rules: ['legacy-default'] }]);
    // 改过一个字就不是原文了
    expect(stalePromptReasons(firstTaskPrompt.replace('桌面', '车载'), none, 'interaction.taskPrompt')).toEqual([]);
  });

  it('当前三个默认提示词本身一律不命中', () => {
    const none = new Set<string>();
    expect(stalePromptReasons(brainConfigSpec.defaults.systemPrompt, none)).toEqual([]);
    expect(stalePromptReasons(interactionConfigSpec.defaults.taskPrompt, none)).toEqual([]);
    expect(stalePromptReasons(interactionConfigSpec.defaults.delegationContract, none)).toEqual([]);
  });
});

describe('体检项 prompt-freshness', () => {
  it('用户实库形状：两段提示词命中 → warn「提示词可能已过期」，明细逐字段列原因，入口跳到第一段的设置项', () => {
    const item = freshness(
      gateway({
        'brain.systemPrompt': { value: USER_BRAIN_PROMPT },
        'interaction.taskPrompt': { value: USER_TASK_PROMPT },
        'interaction.delegationContract': { value: '委派纪律：1) 简单的事前台自己答；2) 发出 delegate_task 后先垫场' },
      }),
      CURRENT_TOOLS,
    );
    expect(item).toMatchObject({ status: 'warn', label: '提示词可能已过期', action: { label: '去恢复默认', href: '/settings?ns=brain&field=systemPrompt' } });
    expect(item.prompts).toEqual([
      {
        namespace: 'brain',
        key: 'systemPrompt',
        label: '任务模型系统提示词',
        reasons: [{ kind: 'runtime-context' }, { kind: 'retired-tool', tools: ['serp_search'] }, { kind: 'legacy-rule', rules: ['cron-for-time'] }],
      },
      { namespace: 'interaction', key: 'taskPrompt', label: '语音模型任务提示词', reasons: [{ kind: 'runtime-context' }, { kind: 'retired-tool', tools: ['delegation_control'] }] },
    ]);
    expect(item.detail).toContain('建议恢复默认');
    expect(item.detail).toContain('serp_search');
  });

  it('存着旧版默认原文：明细给 legacy-default，文案说「整段就是旧版的默认文本」（中英）', () => {
    const firstTaskPrompt = '你是桌面语音助手。用户说话时倾听；遇到需要查询/计算/联网的请求，调用 delegate_task 委派给后台，结果回填后用一句话口播结论。';
    const zh = freshness(gateway({ 'interaction.taskPrompt': { value: firstTaskPrompt } }), CURRENT_TOOLS);
    expect(zh.prompts).toEqual([{ namespace: 'interaction', key: 'taskPrompt', label: '语音模型任务提示词', reasons: [{ kind: 'legacy-rule', rules: ['legacy-default'] }] }]);
    expect(zh.detail).toContain('整段就是旧版的默认文本');
    const en = freshness(gateway({ 'interaction.taskPrompt': { value: firstTaskPrompt } }), CURRENT_TOOLS, 'en');
    expect(en.detail).toContain('is an old default text word for word');
  });

  it('等于默认值的不算；全都没问题 → ok（label「已存提示词」，入口落设置项）', () => {
    const item = freshness(
      gateway({
        'brain.systemPrompt': { value: USER_BRAIN_PROMPT, defaultValue: USER_BRAIN_PROMPT },
        'interaction.taskPrompt': { value: '自己写的、干净的任务提示词' },
      }),
      CURRENT_TOOLS,
    );
    expect(item).toMatchObject({ status: 'ok', label: '已存提示词' });
    expect(item.prompts).toBeUndefined();
    expect(item.action?.href).toBe('/settings?ns=brain&field=systemPrompt');
  });

  it('值来自配置文件：明细标 fromFile；英文文案无中文残留（字段名 / 原因 / 入口）', () => {
    const item = freshness(gateway({ 'interaction.taskPrompt': { value: USER_TASK_PROMPT, source: 'file' } }), CURRENT_TOOLS, 'en');
    expect(item).toMatchObject({ status: 'warn', label: 'Prompts may be outdated', action: { label: 'Restore defaults', href: '/settings?ns=interaction&field=taskPrompt' } });
    expect(item.prompts?.[0]).toMatchObject({ key: 'taskPrompt', fromFile: true, label: 'Voice model task prompt' });
    expect(item.detail).not.toMatch(/[一-鿿、：；，（）]/);
  });
});
