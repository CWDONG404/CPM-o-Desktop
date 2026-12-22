/**
 * 画布模板库（pages/CanvasTemplatesPage）画廊、详情、编辑弹窗共用的小件：类型选项 / 类型名 / 是否免数据 / 时间 / 徽标。
 * 文案一律来自 i18n 文案包的 canvas 面（messages/<locale>/canvas.ts），这里不写死任何用户可见文字。
 */
import { Tag } from 'antd';
import { useMessages } from '../i18n/messages';
import type { CanvasMessages } from './canvasOfficial';
import { isOfficialTemplate, type CanvasTemplateRecord } from '../store/canvases';

/** 模板类型（下拉顺序即此顺序；label 按语言取）。 */
export const KIND_VALUES = ['custom', 'selection', 'bar', 'pie', 'line'] as const;
export type KindValue = (typeof KIND_VALUES)[number];

export function kindOptions(canvas: CanvasMessages): Array<{ value: KindValue; label: string }> {
  return KIND_VALUES.map((value) => ({ value, label: canvas.kinds[value] }));
}

export function kindOf(record: CanvasTemplateRecord): KindValue {
  return record.source.kind === 'custom' ? 'custom' : record.source.preset;
}

export function kindLabel(record: CanvasTemplateRecord, canvas: CanvasMessages): string {
  return canvas.kinds[kindOf(record)];
}

/** 免灌数据即可跑（自足画板：教学演示/小游戏把内容全写在代码里）。 */
export function selfContained(record: CanvasTemplateRecord): boolean {
  return record.source.kind === 'custom' && (record.dataExample === null || record.dataExample === undefined);
}

export const clock = (ts: number): string => {
  const d = new Date(ts);
  return `${d.getMonth() + 1}-${d.getDate()} ${d.toTimeString().slice(0, 5)}`;
};

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * 画廊卡缩略图画框（px）：总高含底边线；预设预览上 / 左右留白，图表底部再留一段与顶部同宽的空——
 * 画幅按 previewChartHeight() 定高排，坐标轴最下面的刻度与类目标签、多序列图例都在画框里（12-01 之前图表按 200px 画、被 139px 的画框裁掉底部）。
 */
export const PREVIEW_FRAME = { height: 150, border: 1, padTop: 10, padX: 12 } as const;

/** 预设图表在缩略图里的总高（含图例）：画框高 − 底边线 − 顶部留白 − 底部同宽留白。 */
export function previewChartHeight(frame: { height: number; border: number; padTop: number } = PREVIEW_FRAME): number {
  return frame.height - frame.border - frame.padTop * 2;
}

export function TemplateBadges({ record }: { record: CanvasTemplateRecord }) {
  const badges = useMessages().canvas.badges;
  return (
    <>
      {isOfficialTemplate(record) && (
        <Tag color="blue" style={{ marginInlineEnd: 0, fontSize: 10.5, lineHeight: '16px' }}>
          {badges.official}
        </Tag>
      )}
      {selfContained(record) && (
        <Tag color="green" style={{ marginInlineEnd: 0, fontSize: 10.5, lineHeight: '16px' }}>
          {badges.noData}
        </Tag>
      )}
    </>
  );
}
