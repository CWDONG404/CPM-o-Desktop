  `- Schema 接受但 CPM-o Desktop 运行时拒绝：${rows.filter((row) => row.schema === 'ACCEPTED_BY_SCHEMA' && row.dispatch === 'PASS').length}`,
    ? '新版 `show_card` 的六种 `card.type` 已在不访问真实模型的条件下通过 Schema、CPM-o Desktop 解析分发和浏览器渲染快照验收。'
  '附件 JSON Schema 没有用 `minItems` 或组合约束表达空集合与 feedback 二选一规则；这些输入会通过纯 Schema 校验，但已被 CPM-o Desktop 运行时校验稳定拒绝。',
