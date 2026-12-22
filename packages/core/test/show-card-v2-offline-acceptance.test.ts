} from '@cpmo/protocol';
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'ws://o5.invalid/v1/realtime'); // 连接由测试注入，端点只需「已配置」
    // 2026-10-16 起默认定义只有 card 一入参（六型卡片）；contentBlockEnabled 打开时另换为 SHOW_CARD_CONTENT_BLOCK_TOOL_DEFINITION。
    const cardAnyOf = schemaDocument.function.parameters.properties.card.anyOf;
    // 六型卡片（无 null 分支）
    expect(cardAnyOf).toHaveLength(6);
    expect(cardAnyOf.filter((branch) => branch.type === 'object')).toHaveLength(6);
    expect(schemaDocument.function.parameters.required).toEqual(['card']);
