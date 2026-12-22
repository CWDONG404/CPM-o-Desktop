#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const outputDir = path.join(root, 'artifacts/show-card-v2-offline');
const coreRows = JSON.parse(fs.readFileSync(path.join(outputDir, 'core-results.json'), 'utf8'));
const renderRows = JSON.parse(fs.readFileSync(path.join(outputDir, 'render-results.json'), 'utf8'));
const renderById = new Map(renderRows.map((row) => [row.id, row.render]));
const rows = coreRows.map((row) => {
  if (row.category !== 'legal') return row;
  const render = renderById.get(row.id) ?? 'FAIL';
  return { ...row, render, conclusion: row.conclusion === 'PASS' && render === 'PASS' ? 'PASS' : 'FAIL' };
});
const passed = rows.filter((row) => row.conclusion === 'PASS').length;
const failed = rows.filter((row) => row.conclusion !== 'PASS');
const categories = Object.fromEntries(
  [...new Set(rows.map((row) => row.category))].map((category) => [
    category,
    {
      total: rows.filter((row) => row.category === category).length,
      failed: rows.filter((row) => row.category === category && row.conclusion !== 'PASS').length,
    },
  ]),
);
const legacyMisdispatch = rows.some(
  (row) => row.category === 'old_tool_name' && !String(row.actualTool).startsWith('ignored:'),
);

const lines = [
  '# show_card v2 离线验收报告',
  '',
  `- 总用例：${rows.length}`,
  `- 通过：${passed}`,
  `- 失败：${failed.length}`,
  `- 通过率：${((passed / rows.length) * 100).toFixed(2)}%`,
  `- 是否误调旧工具：${legacyMisdispatch ? '是' : '否'}`,
  `- 分类统计：${Object.entries(categories).map(([name, value]) => `${name} ${value.total - value.failed}/${value.total}`).join('；')}`,
  `- Schema 接受但 CPM-o Desktop 运行时拒绝：${rows.filter((row) => row.schema === 'ACCEPTED_BY_SCHEMA' && row.dispatch === 'PASS').length}`,
  '',
  '| 编号 | 期望工具 | 实际工具 | Schema 校验 | 解析分发 | 渲染快照 | 结论 |',
  '| --- | --- | --- | --- | --- | --- | --- |',
  ...rows.map((row) =>
    `| ${row.id} | ${row.expectedTool} | ${row.actualTool} | ${row.schema} | ${row.dispatch} | ${row.render} | ${row.conclusion} |`,
  ),
  '',
  '## 离线结论',
  '',
  failed.length === 0
    ? '新版 `show_card` 的六种 `card.type` 已在不访问真实模型的条件下通过 Schema、CPM-o Desktop 解析分发和浏览器渲染快照验收。'
    : `存在 ${failed.length} 条失败用例，不能判定六种卡片全部调通。`,
  '',
  '附件 JSON Schema 没有用 `minItems` 或组合约束表达空集合与 feedback 二选一规则；这些输入会通过纯 Schema 校验，但已被 CPM-o Desktop 运行时校验稳定拒绝。',
  '',
  '## 无法离线覆盖',
  '',
  '- 真实 O5 是否会根据用户表达主动选择 `show_card`。',
  '- 真实 O5 是否会稳定生成符合 Schema 的参数。',
  '- 真实模型服务的鉴权、排队、音频输入和线上延迟。',
  '',
];

fs.mkdirSync(outputDir, { recursive: true });
const reportPath = path.join(outputDir, 'report.md');
fs.writeFileSync(reportPath, `${lines.join('\n')}\n`);
console.log(lines.join('\n'));
process.exitCode = failed.length === 0 ? 0 : 1;
