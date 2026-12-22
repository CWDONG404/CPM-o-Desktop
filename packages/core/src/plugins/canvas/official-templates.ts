/**
 * 官方内置画布模板（id 一律 tpl_official_*）：随 v21 迁移种子入库（只种一次——之后
 * 用户可删可改），「恢复官方模板」把这份定义覆盖回去（补回被删的、覆盖被改的）。
 * 定义放独立文件：sqlite.ts（迁移种子 SQL）与 canvas 插件（恢复）共用同一份，绝不双源。
 */
import { OFFICIAL_CANVAS_TEMPLATE_PREFIX, type CanvasTemplateSource } from '@cpmo/protocol';

export interface OfficialCanvasTemplate {
  id: string;
  name: string;
  source: CanvasTemplateSource;
  dataExample: unknown;
}

/** 种子行的固定时间戳（迁移必须确定性；恢复时 updated_at 用当下时刻）。 */
export const OFFICIAL_TEMPLATE_SEED_TS = 1788950000000; // 2026-09-09

/** 正弦波教学演示（免数据自足画板：滑块调频率/振幅——「点开即用」的示范）。 */
const SINE_DEMO_CODE = {
  height: 300,
  html: `<div style="text-align:center">
<canvas id="w" width="440" height="180" style="border:1px solid #ddd;border-radius:8px;max-width:100%"></canvas>
<div style="font-size:12px;color:#555;margin-top:8px">
频率 <input id="f" type="range" min="1" max="8" value="2" style="vertical-align:middle">
振幅 <input id="a" type="range" min="10" max="80" value="50" style="vertical-align:middle">
<span id="lbl"></span></div></div>`,
  js: `var cv=document.getElementById('w'),cx=cv.getContext('2d'),t=0;
var f=document.getElementById('f'),a=document.getElementById('a'),lbl=document.getElementById('lbl');
function draw(){
  var F=Number(f.value),A=Number(a.value);
  lbl.textContent=' f='+F+' A='+A;
  cx.clearRect(0,0,440,180);
  cx.strokeStyle='#ccc'; cx.beginPath(); cx.moveTo(0,90); cx.lineTo(440,90); cx.stroke();
  cx.strokeStyle='#2a78d6'; cx.lineWidth=2; cx.beginPath();
  for(var x=0;x<=440;x++){ var y=90-A*Math.sin((x/440)*F*2*Math.PI+t); x===0?cx.moveTo(x,y):cx.lineTo(x,y); }
  cx.stroke(); t+=0.05; requestAnimationFrame(draw);
}
draw();`,
};

export const OFFICIAL_CANVAS_TEMPLATES: readonly OfficialCanvasTemplate[] = [
  {
    id: `${OFFICIAL_CANVAS_TEMPLATE_PREFIX}bar`,
    name: '柱状图',
    source: { kind: 'preset', preset: 'bar' },
    dataExample: {
      categories: ['一月', '二月', '三月', '四月'],
      series: [
        { name: '系列甲', values: [120, 180, 150, 220] },
        { name: '系列乙', values: [80, 90, 140, 160] },
      ],
      unit: '',
    },
  },
  {
    id: `${OFFICIAL_CANVAS_TEMPLATE_PREFIX}pie`,
    name: '饼状图',
    source: { kind: 'preset', preset: 'pie' },
    dataExample: { points: [{ label: '甲', value: 45 }, { label: '乙', value: 30 }, { label: '丙', value: 15 }, { label: '其他', value: 10 }] },
  },
  {
    id: `${OFFICIAL_CANVAS_TEMPLATE_PREFIX}line`,
    name: '折线图',
    source: { kind: 'preset', preset: 'line' },
    dataExample: { points: [{ label: '周一', value: 12 }, { label: '周二', value: 19 }, { label: '周三', value: 14 }, { label: '周四', value: 26 }, { label: '周五', value: 22 }], unit: '' },
  },
  {
    id: `${OFFICIAL_CANVAS_TEMPLATE_PREFIX}selection`,
    name: '选择卡',
    source: { kind: 'preset', preset: 'selection' },
    dataExample: {
      mode: 'single',
      options: [
        { id: 'a', label: '方案 A', description: '一句话说明', emoji: '🅰️' },
        { id: 'b', label: '方案 B', description: '一句话说明', emoji: '🅱️' },
      ],
    },
  },
  {
    id: `${OFFICIAL_CANVAS_TEMPLATE_PREFIX}sine`,
    name: '正弦波演示',
    source: { kind: 'custom', code: SINE_DEMO_CODE },
    dataExample: null,
  },
];

/** sqlite 字符串字面量转义（迁移 exec 不吃参数，单引号翻倍即可）。 */
function sqlQuote(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

/** v21 迁移用的官方模板种子 SQL（INSERT OR IGNORE：只在迁移那一次生效，之后删改自由）。 */
export function officialCanvasTemplateSeedSql(): string {
  return OFFICIAL_CANVAS_TEMPLATES.map(
    (template) =>
      `INSERT OR IGNORE INTO canvas_templates (id, name, source_json, data_example_json, usage_count, created_at, updated_at) VALUES (` +
      `${sqlQuote(template.id)}, ${sqlQuote(template.name)}, ${sqlQuote(JSON.stringify(template.source))}, ` +
      `${sqlQuote(JSON.stringify(template.dataExample ?? null))}, 0, ${OFFICIAL_TEMPLATE_SEED_TS}, ${OFFICIAL_TEMPLATE_SEED_TS});`,
  ).join('\n  ');
}
