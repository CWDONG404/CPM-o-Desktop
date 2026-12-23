/**
 * 前台工具描述本地化（interaction-bridge/tool-locale.ts + tool-locale-en.ts）：
 * - 路径表每条路径都真实存在、那里原本就有 description（防工具定义结构漂移后英文静默不生效）；
 * - 每个标准前台工具的每个 description 都有英文（漏翻会在英文会话里露出中文）；
 * - 中文原样返回同一引用；英文深拷贝、不改原定义；未知工具（动态扩展 / 任务模型工具）不动。
 */
import { describe, expect, it } from 'vitest';
import { SHOW_CARD_CONTENT_BLOCK_TOOL_DEFINITION, type ToolDefinition } from '@cpmo/protocol';
import { FOREGROUND_TOOLS } from '../src/plugins/interaction-bridge';
import { TOOL_DESCRIPTIONS_EN } from '../src/plugins/interaction-bridge/tool-locale-en';
import { localizeForegroundTools, nodeAtPath } from '../src/plugins/interaction-bridge/tool-locale';
import { descriptionsOf, hasCjkOutsideMarkers } from './prompt-locale-harness';

const byName = new Map(FOREGROUND_TOOLS.map((tool) => [tool.function.name, tool]));

describe('英文工具描述路径表', () => {
  it('每条路径都指向真实存在、原本带 description 的节点', () => {
    const missing: string[] = [];
    for (const [name, paths] of Object.entries(TOOL_DESCRIPTIONS_EN)) {
      const tool = byName.get(name);
      if (tool === undefined) {
        missing.push(`${name}（工具不在 FOREGROUND_TOOLS）`);
        continue;
      }
      for (const path of Object.keys(paths)) {
        const holderOf = (fn: ToolDefinition['function']) => (path === 'description' ? fn : nodeAtPath(fn, path));
        const hasDesc = (fn: ToolDefinition['function']) => typeof (holderOf(fn) as { description?: unknown } | undefined)?.description === 'string';
        // contentBlockEnabled 打开时 show_card 换成带 tool_call_id 的版本（默认开）：路径可在任一版本上存在
        const ok = hasDesc(tool.function) || (name === 'show_card' && hasDesc(SHOW_CARD_CONTENT_BLOCK_TOOL_DEFINITION.function));
        if (!ok) missing.push(`${name}:${path}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('标准前台工具的每个 description 都有英文（路径表覆盖全部描述，含内容卡片版 show_card）', () => {
    const uncovered: string[] = [];
    const tools: ToolDefinition[] = FOREGROUND_TOOLS.map((tool) =>
      tool.function.name === 'show_card' ? (SHOW_CARD_CONTENT_BLOCK_TOOL_DEFINITION as unknown as ToolDefinition) : tool,
    );
    for (const tool of [...FOREGROUND_TOOLS, ...tools]) {
      const table = TOOL_DESCRIPTIONS_EN[tool.function.name] ?? {};
      for (const { path } of descriptionsOf(tool.function)) {
        const key = path === '' ? 'description' : path.slice(1);
        if (!(key in table)) uncovered.push(`${tool.function.name}:${key}`);
      }
    }
    expect(uncovered).toEqual([]);
  });

  it('英文描述不含中文（引用的 harness 中文标记除外），也不留空', () => {
    for (const [name, paths] of Object.entries(TOOL_DESCRIPTIONS_EN)) {
      for (const [path, text] of Object.entries(paths)) {
        expect(hasCjkOutsideMarkers(text), `${name}:${path}`).toBe(false);
        expect(text.trim(), `${name}:${path}`).not.toBe('');
      }
    }
  });
});

describe('localizeForegroundTools', () => {
  it("base='zh-CN' 原样返回同一引用", () => {
    expect(localizeForegroundTools(FOREGROUND_TOOLS, 'zh-CN')).toBe(FOREGROUND_TOOLS);
  });

  it("base='en'：深拷贝替换，原定义不变；未知工具原样（同一引用）", () => {
    const before = JSON.stringify(FOREGROUND_TOOLS);
    const extension: ToolDefinition = {
      type: 'function',
      function: { name: 'weather_ext', description: '查天气的扩展工具', parameters: { type: 'object', properties: {}, required: [] } },
    };
    const localized = localizeForegroundTools([...FOREGROUND_TOOLS, extension], 'en');
    expect(JSON.stringify(FOREGROUND_TOOLS)).toBe(before);
    expect(localized.at(-1)).toBe(extension);
    const delegate = localized.find((tool) => tool.function.name === 'delegate_task')!;
    expect(delegate).not.toBe(byName.get('delegate_task'));
    expect(delegate.function.description).toBe(TOOL_DESCRIPTIONS_EN.delegate_task!.description);
    const props = (delegate.function.parameters as { properties: Record<string, { description: string }> }).properties;
    // 2026-10-16 起只有 message（task_id / after 查询形态不再写进定义，本地化仍翻译其描述但工具里不出现）
    expect(Object.keys(props)).toEqual(['message']);
    expect(props.message!.description).toBe(TOOL_DESCRIPTIONS_EN.delegate_task!['parameters.properties.message']);
  });

  it('show_card：原文描述逐字在前，中文现有的内容卡片用法翻译后追加；strict / required / 分支数不变', () => {
    const showCard = localizeForegroundTools(FOREGROUND_TOOLS, 'en').find((tool) => tool.function.name === 'show_card')!;
    expect(showCard.function.strict).toBe(true);
    expect(showCard.function.description).toMatch(
      /^Render one structured card in the conversation/,
    );
    expect(showCard.function.description).toContain('card.type supports only text / feedback / list / score / weather / map.');
    // 默认不带 tool_call_id（那是 contentBlockEnabled 下的变体）
    const parameters = showCard.function.parameters as { required: string[]; properties: { card: { anyOf: unknown[] } } };
    expect(parameters.required).toEqual(['card']);
    expect(parameters.properties.card.anyOf).toHaveLength(6);
  });
});
