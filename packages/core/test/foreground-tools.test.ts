/**
 * 前台工具面钳制单测（checkpoint 红线：工具面多一个没训练过的函数可能让模型只垫场不发
 * function call）。
 *
 * 覆盖：
 * - 委派与进度查询**合并为 delegate_task 一个函数**（带 message=发起/追加，只带 task_id=查进度）；
 *   不再声明 delegation_control / query_task_progress 两个历史函数；
 * - calculate / show_card / web_search / location / time 各自独立开关；
 * - 默认工具由配置默认值决定；这里分别验证开关钳制。
 */
import { describe, expect, it } from 'vitest';
import { FOREGROUND_TOOLS } from '../src/plugins/interaction-bridge';
import { TOOL_DESCRIPTIONS_EN } from '../src/plugins/interaction-bridge/tool-locale-en';
import { FOREGROUND_FIXED_SEGMENTS } from '../src/plugins/interaction-bridge/foreground-segments';
import { filterForegroundTools, o5ConfigSpec } from '../src/plugins/o5-adapter';

function functionOf(name: string) {
  return FOREGROUND_TOOLS.find((tool) => tool.function.name === name);
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('expected object');
  return value as Record<string, unknown>;
}

function assertStrictObjects(value: unknown): void {
  if (Array.isArray(value)) {
    value.forEach(assertStrictObjects);
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  const node = value as Record<string, unknown>;
  if (node.type === 'object') {
    expect(node.additionalProperties).toBe(false);
    const properties = asRecord(node.properties);
    expect(new Set(node.required as string[])).toEqual(new Set(Object.keys(properties)));
  }
  Object.values(node).forEach(assertStrictObjects);
}

describe('foreground tool definitions', () => {
  it('retrieve_memory accepts only query and has an independent enabled-by-default switch', () => {
    const definition = functionOf('retrieve_memory')!;
    expect(definition.function.parameters).toMatchObject({ required: ['query'], additionalProperties: false });
    expect(Object.keys(asRecord(asRecord(definition.function.parameters).properties))).toEqual(['query']);
    expect(o5ConfigSpec.defaults.memoryRetrieveEnabled).toBe(true);
    expect(filterForegroundTools(FOREGROUND_TOOLS, { ...o5ConfigSpec.defaults, memoryRetrieveEnabled: false })
      .some((tool) => tool.function.name === 'retrieve_memory')).toBe(false);
  });

  it('open_url 只收一个可选 url（留空=用户最近发的那条）、默认开着、关了就从工具面剔除', () => {
    const definition = functionOf('open_url')!;
    // url 刻意不 required：v4 的工具调用走 XML，参数里带 & 会被服务端打回，用户发的链接由 harness 自己认
    expect(definition.function.parameters).toMatchObject({ required: [] });
    expect(Object.keys(asRecord(asRecord(definition.function.parameters).properties))).toEqual(['url']);
    expect(definition.function.description).toMatch(/url 留空不要填/);
    // 说明里要写明「只打开、读不到正文」——否则模型会拿它当抓网页用
    expect(definition.function.description).toMatch(/读不到网页内容/);
    expect(o5ConfigSpec.defaults.openUrlEnabled).toBe(true);
    expect(
      filterForegroundTools(FOREGROUND_TOOLS, { ...o5ConfigSpec.defaults, openUrlEnabled: false }).some(
        (tool) => tool.function.name === 'open_url',
      ),
    ).toBe(false);
  });

  it('take_photo 只收可选 delay_seconds、默认关、只有显式打开才进工具面', () => {
    const definition = functionOf('take_photo')!;
    expect(definition.function.parameters).toMatchObject({ required: [] });
    expect(Object.keys(asRecord(asRecord(definition.function.parameters).properties))).toEqual(['delay_seconds']);
    // 说明里要写明「摄像头没开」的返回——否则模型没开摄像头也会说拍好了
    expect(definition.function.description).toMatch(/camera_off/);
    expect(o5ConfigSpec.defaults.photoEnabled).toBe(false);
    const names = (switches: Parameters<typeof filterForegroundTools>[1]) =>
      filterForegroundTools(FOREGROUND_TOOLS, switches).map((tool) => tool.function.name);
    expect(names({ ...o5ConfigSpec.defaults })).not.toContain('take_photo');
    const { photoEnabled: _omit, ...withoutPhoto } = o5ConfigSpec.defaults;
    expect(names(withoutPhoto)).not.toContain('take_photo');
    expect(names({ ...o5ConfigSpec.defaults, photoEnabled: true })).toContain('take_photo');
  });

  it('take_photo 的三种时机写进描述与工具路由（中英各一套）：默认 3 秒倒计时 / 等用户数完 / 等姿势期间不带倒计时', () => {
    const definition = functionOf('take_photo')!;
    const delay = asRecord(asRecord(asRecord(definition.function.parameters).properties).delay_seconds).description as string;
    const en = TOOL_DESCRIPTIONS_EN.take_photo!;
    const zhHint = FOREGROUND_FIXED_SEGMENTS['zh-CN'].toolHints.take_photo!;
    const enHint = FOREGROUND_FIXED_SEGMENTS.en.toolHints.take_photo!;
    // ① 没有任何约定的「拍张照 / 开始拍照」：填 3，界面走 3、2、1 大字倒计时（不填就没有倒计时浮层）
    for (const text of [definition.function.description, delay, zhHint]) expect(text).toMatch(/3、2、1|填 3/);
    for (const text of [en.description!, en['parameters.properties.delay_seconds']!, enHint]) expect(text).toMatch(/3, 2, 1|delay_seconds 3|delay_seconds=3/);
    // ② 用户自己数「三、二、一」：等最后那个词再拍，不叠倒计时
    expect(definition.function.description).toMatch(/茄子/);
    expect(zhHint).toMatch(/茄子/);
    expect(en.description!).toMatch(/cheese/);
    expect(enHint).toMatch(/cheese/);
    // ③ 约定姿势：没摆好先不调用、过一会儿再看；摆好了立刻拍且不填 delay_seconds
    expect(definition.function.description).toMatch(/还没摆好就先别调用/);
    expect(zhHint).toMatch(/还没摆好就先不调用/);
    for (const text of [en.description!, enHint]) expect(text).toMatch(/not in position yet, do not call it/);
    // 等姿势 / 用户自己数数这两种情形明确不填 delay_seconds（带倒计时会提前开拍、或把新请求打断上一张）
    expect(delay).toMatch(/一律不填/);
    expect(en['parameters.properties.delay_seconds']!).toMatch(/Leave it out in all three of/);
  });

  it('浏览器伴读三件（page_read / page_highlight / page_tour）：参数最少、默认关、一个开关管三个', () => {
    const props = (name: string) => Object.keys(asRecord(asRecord(functionOf(name)!.function.parameters).properties));
    expect(props('page_read')).toEqual([]);
    expect(props('page_highlight')).toEqual(['block', 'note']);
    expect(asRecord(functionOf('page_highlight')!.function.parameters).required).toEqual(['block', 'note']);
    expect(asRecord(asRecord(asRecord(functionOf('page_highlight')!.function.parameters).properties).block).type).toBe('integer');
    expect(props('page_tour')).toEqual(['action', 'blocks']);
    expect(asRecord(functionOf('page_tour')!.function.parameters).required).toEqual(['action']);
    // 参数里不出现 CSS 选择器（v4 工具调用走 XML 反序列化，选择器里的 > " [ = 会被打回）
    for (const name of ['page_read', 'page_highlight', 'page_tour']) {
      expect(JSON.stringify(functionOf(name)!.function.parameters)).not.toMatch(/selector/);
    }
    expect(o5ConfigSpec.defaults.readingCompanionEnabled).toBe(false);
    const names = (switches: Parameters<typeof filterForegroundTools>[1]) =>
      filterForegroundTools(FOREGROUND_TOOLS, switches).map((tool) => tool.function.name);
    const companion = ['page_read', 'page_highlight', 'page_tour'];
    expect(names({ ...o5ConfigSpec.defaults }).filter((name) => companion.includes(name))).toEqual([]);
    const { readingCompanionEnabled: _omit, ...withoutSwitch } = o5ConfigSpec.defaults;
    expect(names(withoutSwitch).filter((name) => companion.includes(name))).toEqual([]);
    expect(names({ ...o5ConfigSpec.defaults, readingCompanionEnabled: true })).toEqual(expect.arrayContaining(companion));
  });

  it('前台工具面包含统一 direct 工具，后台任务仍只有 delegate_task 一个入口', () => {
    expect(functionOf('delegate_task')).toBeDefined();
    expect(functionOf('show_card')).toBeDefined();
    expect(functionOf('web_search')).toBeDefined();
    expect(functionOf('calculate')).toBeDefined();
    expect(functionOf('delegation_control')).toBeUndefined();
    expect(functionOf('query_task_progress')).toBeUndefined();
  });

  it('delegate_task：2026-10-16 起只有 message 一个入参（发起/追加/换题/取消/催进度都走 message）', () => {
    const tool = functionOf('delegate_task');
    const props = (tool!.function.parameters as { properties: Record<string, unknown> }).properties;
    // 查进度也发带 message 的委派，不再有 task_id / after 入参（旧查询形态在桥里兼容处理）
    expect(Object.keys(props)).toEqual(['message']);
    expect((tool!.function.parameters as { required: unknown[] }).required).toEqual([]);
    expect(tool!.function.description).toContain('交给后台');
    expect(tool!.function.strict).toBeNull();
  });

  it('show_card 默认：一入参（card），六个 anyOf 分支，strict；contentBlockEnabled 打开时顶层多 tool_call_id', () => {
    const tool = functionOf('show_card');
    expect(tool?.function.strict).toBe(true);
    const parameters = asRecord(tool?.function.parameters);
    // 2026-10-16 起：默认只有 card 一个入参，不含 tool_call_id（contentBlockEnabled 打开才换成 SHOW_CARD_CONTENT_BLOCK_TOOL_DEFINITION）
    expect(parameters.required).toEqual(['card']);
    expect(Object.keys(asRecord(parameters.properties))).toEqual(['card']);
    expect(JSON.stringify(parameters)).not.toContain('card_ref');

    // card union 六型（无 null 分支）
    const card = asRecord(asRecord(parameters.properties).card);
    const branches = card.anyOf as Array<Record<string, unknown>>;
    const objectBranches = branches.filter((branch) => branch.type === 'object');
    expect(objectBranches).toHaveLength(6);
    expect(objectBranches.map((branch) => asRecord(asRecord(branch.properties).type).const)).toEqual([
      'text',
      'feedback',
      'list',
      'score',
      'weather',
      'map',
    ]);
    assertStrictObjects(parameters);
  });
});

describe('filterForegroundTools（工具面钳制）', () => {
  const on = {
    delegateTaskEnabled: true,
    showCardEnabled: true,
    contentBlockEnabled: false,
    searchEnabled: false,
    calculateEnabled: false,
    locationEnabled: false,
    timeEnabled: false,
    cardEventEnabled: true,
    mapSearchEnabled: false,
  };

  it('显式关闭搜索/计算时：保留委派、卡片与 card_event，剔除关闭项和历史工具', () => {
    const names = filterForegroundTools(FOREGROUND_TOOLS, on).map((t) => t.function.name);
    expect(names).toContain('delegate_task');
    expect(names).toContain('show_card');
    expect(names).not.toContain('delegation_control');
    expect(names).not.toContain('query_task_progress');
    expect(names).not.toContain('web_search');
    expect(names).not.toContain('calculate');
  });

  it('打开搜索后工具面使用 web_search，不恢复历史控制或进度函数', () => {
    const names = filterForegroundTools(FOREGROUND_TOOLS, { ...on, searchEnabled: true })
      .map((t) => t.function.name);
    expect([...names].sort()).toEqual(['card_event', 'delegate_task', 'open_url', 'retrieve_memory', 'show_card', 'web_search']);
  });

  it('delegateTaskEnabled=false：委派面剔除（历史控制/进度函数本就不在）', () => {
    const names = filterForegroundTools(FOREGROUND_TOOLS, { ...on, delegateTaskEnabled: false }).map(
      (t) => t.function.name,
    );
    expect(names).not.toContain('delegate_task');
    expect(names).not.toContain('delegation_control');
    expect(names).not.toContain('query_task_progress');
  });

  it('showCardEnabled=false：只剔卡片，不影响委派', () => {
    const names = filterForegroundTools(FOREGROUND_TOOLS, { ...on, showCardEnabled: false }).map(
      (t) => t.function.name,
    );
    expect(names).not.toContain('show_card');
    expect(names).toContain('delegate_task');
  });

  it('contentBlockEnabled 默认关（总闸；展示入口已并入 show_card，无独立前台工具）', () => {
    // 默认开关值来自 o5ConfigSpec：show_card 顶层新增 tool_call_id 入参需训练侧跟进后才开
    const defaults = o5ConfigSpec.defaults as unknown as Record<string, unknown>;
    expect(defaults.contentBlockEnabled).toBe(false);
    // 展示统一走 show_card，不再有独立 show_content_block 工具（历史工具彻底移除）
    expect(functionOf('show_content_block')).toBeUndefined();
    const names = filterForegroundTools(FOREGROUND_TOOLS, on).map((t) => t.function.name);
    expect(names).not.toContain('show_content_block');
  });

  it('contentBlockEnabled 只作 show_card 承接的总闸，翻转不改动前台工具面（不新增任何工具）', () => {
    const off = filterForegroundTools(FOREGROUND_TOOLS, on).map((t) => t.function.name).sort();
    const onNames = filterForegroundTools(FOREGROUND_TOOLS, { ...on, contentBlockEnabled: true })
      .map((t) => t.function.name)
      .sort();
    // 该开关只在 interaction-bridge 里控 show_card 的 block 分支，不影响工具面钳制
    expect(onNames).toEqual(off);
    expect(onNames).not.toContain('show_content_block');
    expect(onNames).toContain('show_card');
  });

  it('searchEnabled=false 时剔除 web_search；打开后暴露', () => {
    const namesOff = filterForegroundTools(FOREGROUND_TOOLS, on).map((t) => t.function.name);
    expect(namesOff).not.toContain('web_search');
    const namesOn = filterForegroundTools(FOREGROUND_TOOLS, { ...on, searchEnabled: true }).map((t) => t.function.name);
    expect(namesOn).toContain('web_search');
  });

  it('calculateEnabled=false 时剔除 calculate；打开后只新增 calculate', () => {
    const namesOff = filterForegroundTools(FOREGROUND_TOOLS, on).map((t) => t.function.name);
    expect(namesOff).not.toContain('calculate');
    const namesOn = filterForegroundTools(FOREGROUND_TOOLS, { ...on, calculateEnabled: true }).map(
      (t) => t.function.name,
    );
    expect(namesOn).toContain('calculate');
  });

  it('位置与时间工具使用独立开关', () => {
    const namesOff = filterForegroundTools(FOREGROUND_TOOLS, on).map((t) => t.function.name);
    expect(namesOff).not.toContain('get_client_location');
    expect(namesOff).not.toContain('get_current_time');

    const namesOn = filterForegroundTools(FOREGROUND_TOOLS, {
      ...on,
      locationEnabled: true,
      timeEnabled: true,
    }).map((t) => t.function.name);
    expect(namesOn).toContain('get_client_location');
    expect(namesOn).toContain('get_current_time');
  });

  it('card_event 可由 MiniCPM-o 5.5 主动调用，并有独立开关', () => {
    expect(functionOf('card_event')?.function.description).toContain('主动调用');
    expect(filterForegroundTools(FOREGROUND_TOOLS, on).map((tool) => tool.function.name)).toContain('card_event');
    expect(filterForegroundTools(FOREGROUND_TOOLS, { ...on, cardEventEnabled: false }).map((tool) => tool.function.name))
      .not.toContain('card_event');
  });

  it('业务直出默认工具与飞书契约一致，位置、时间和 card_event 按需开启', () => {
    expect(o5ConfigSpec.defaults.searchEnabled).toBe(true);
    expect(o5ConfigSpec.defaults.calculateEnabled).toBe(true);
    expect(o5ConfigSpec.defaults.showCardEnabled).toBe(true);
    expect(o5ConfigSpec.defaults.locationEnabled).toBe(false);
    expect(o5ConfigSpec.defaults.timeEnabled).toBe(false);
    expect(o5ConfigSpec.defaults.cardEventEnabled).toBe(false);
    expect(o5ConfigSpec.defaults.mapSearchEnabled).toBe(false);
  });
});

describe('map_search（高德地点搜索 → show_card 地图卡）', () => {
  const base = {
    delegateTaskEnabled: true,
    showCardEnabled: true,
    contentBlockEnabled: false,
    searchEnabled: true,
    calculateEnabled: true,
    locationEnabled: false,
    timeEnabled: false,
    cardEventEnabled: false,
    mapSearchEnabled: false,
  };

  it('工具定义：搜地点给 query（city / types / max 可选），查路线给 origin + destination（mode 可选）；描述交代两种结果走法', () => {
    const tool = functionOf('map_search');
    expect(tool).toBeDefined();
    const params = asRecord(tool!.function.parameters);
    expect(params.required).toEqual([]);
    expect(Object.keys(asRecord(params.properties)).sort()).toEqual(['city', 'destination', 'max', 'mode', 'origin', 'query', 'types']);
    expect(asRecord(asRecord(params.properties).mode).enum).toEqual(['driving', 'walking']);
    expect(tool!.function.description).toContain('show_card');
    expect(tool!.function.description).toContain('路线');
    expect(tool!.function.description).toContain('不要估算距离');
  });

  it('默认关闭：未训练过的 checkpoint 不暴露 map_search', () => {
    expect(o5ConfigSpec.defaults.mapSearchEnabled).toBe(false);
    const names = filterForegroundTools(FOREGROUND_TOOLS, base).map((t) => t.function.name);
    expect(names).not.toContain('map_search');
  });

  it('mapSearchEnabled=true 时只新增 map_search，其余工具面不变', () => {
    const off = filterForegroundTools(FOREGROUND_TOOLS, base).map((t) => t.function.name).sort();
    const on = filterForegroundTools(FOREGROUND_TOOLS, { ...base, mapSearchEnabled: true }).map((t) => t.function.name).sort();
    expect(on).toContain('map_search');
    expect(on.filter((n) => n !== 'map_search')).toEqual(off);
  });
});
