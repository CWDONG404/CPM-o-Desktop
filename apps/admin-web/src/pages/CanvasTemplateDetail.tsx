/**
 * 画布模板详情（pages/CanvasTemplatesPage 点卡进入）：元信息 / 后台复现口令（一行可复制）/ 数据示例（默认折叠）/ 完整渲染代码。
 * 页头动作：主操作「直接运行」、次要「编辑」，删除收进「⋯」更多菜单（二次确认弹窗由画布页给：危险样式、失败如实报错并留在详情页）。
 * 文案来自 i18n 文案包的 canvas.detail；record 由画布页给展示用副本（官方模板的名字与示例标签已按语言本地化）。
 */
import { ArrowLeftOutlined, CaretRightOutlined, DeleteOutlined, EditOutlined, MoreOutlined } from '@ant-design/icons';
import { Button, Collapse, Dropdown, Tag, Tooltip, Typography } from 'antd';
import { useMessages } from '../i18n/messages';
import { BORDER_SUBTLE, FONT_UTILITY, SURFACE_SUBTLE, TEXT_PRIMARY, TEXT_SECONDARY } from '../theme/tokens';
import type { CanvasTemplateRecord } from '../store/canvases';
import { showCanvasCommand } from '../utils/canvasCommand';
import { TemplateBadges, clock, kindLabel, selfContained } from './canvasTemplateMeta';

const PRE_STYLE = {
  margin: 0,
  padding: '8px 10px',
  background: SURFACE_SUBTLE,
  border: `1px solid ${BORDER_SUBTLE}`,
  borderRadius: 8,
  fontSize: 11.5,
  fontFamily: FONT_UTILITY,
  lineHeight: 1.55,
  overflow: 'auto',
} as const;

function CodeBlock({ label, code }: { label: string; code: string | undefined }) {
  if (code === undefined || code === '') return null;
  return (
    <div>
      <div style={{ fontSize: 11, color: TEXT_SECONDARY, margin: '8px 0 4px' }}>{label}</div>
      <pre style={{ ...PRE_STYLE, maxHeight: 300, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{code}</pre>
    </div>
  );
}

/** 数据示例：有数据的默认折叠（JSON 往往很长，先看代码与口令）；免数据画板只给一行说明。 */
function DataExample({ record }: { record: CanvasTemplateRecord }) {
  const words = useMessages().canvas.detail;
  if (record.dataExample === null || record.dataExample === undefined) {
    return <div style={{ fontSize: 11.5, color: TEXT_SECONDARY, marginTop: 12 }}>{words.noData}</div>;
  }
  return (
    <Collapse
      size="small"
      style={{ marginTop: 12 }}
      items={[
        {
          key: 'data',
          label: <span style={{ fontSize: 12 }}>{words.dataExample}</span>,
          children: <pre style={{ ...PRE_STYLE, maxHeight: 240 }}>{JSON.stringify(record.dataExample, null, 2)}</pre>,
        },
      ]}
    />
  );
}

export interface TemplateDetailProps {
  record: CanvasTemplateRecord;
  onBack(): void;
  onRun(): void;
  onEdit(): void;
  /** 点了「更多 › 删除模板」：二次确认与成功 / 失败提示由调用方给（弹窗挂在页面上，删完回画廊也不会被卸掉）。 */
  onRemove(): void;
}

export function TemplateDetail({ record, onBack, onRun, onEdit, onRemove }: TemplateDetailProps) {
  const canvas = useMessages().canvas;
  const words = canvas.detail;
  return (
    <div style={{ maxWidth: 920 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <Button size="small" icon={<ArrowLeftOutlined />} onClick={onBack}>
          {words.back}
        </Button>
        <span style={{ fontSize: 15, fontWeight: 500, color: TEXT_PRIMARY }}>{record.name}</span>
        <Tag style={{ marginInlineEnd: 0, fontSize: 11 }}>{kindLabel(record, canvas)}</Tag>
        <TemplateBadges record={record} />
        <span style={{ flex: 1 }} />
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <Tooltip title={selfContained(record) ? words.runReady : words.runData}>
            <Button type="primary" size="small" icon={<CaretRightOutlined />} onClick={onRun}>
              {words.run}
            </Button>
          </Tooltip>
          <Button size="small" icon={<EditOutlined />} onClick={onEdit}>
            {words.edit}
          </Button>
          <Dropdown
            trigger={['click']}
            placement="bottomRight"
            menu={{
              items: [{ key: 'delete', danger: true, icon: <DeleteOutlined />, label: words.remove }],
              onClick: ({ key }) => {
                if (key === 'delete') onRemove();
              },
            }}
          >
            <Button size="small" type="text" icon={<MoreOutlined />} aria-label={canvas.moreAria} />
          </Dropdown>
        </span>
      </div>
      <div style={{ fontSize: 11.5, color: TEXT_SECONDARY, marginTop: 6 }}>
        {words.usage(record.usageCount)} · {words.updated(clock(record.updatedAt))}
      </div>
      <div style={{ fontSize: 11.5, color: TEXT_SECONDARY, marginTop: 4, display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap' }}>
        <span>{words.command}</span>
        <Typography.Text code copyable style={{ fontFamily: FONT_UTILITY, fontSize: 11.5, wordBreak: 'break-all' }}>
          {showCanvasCommand(record)}
        </Typography.Text>
        <span>{selfContained(record) ? words.commandReady : words.commandData}</span>
      </div>
      <DataExample record={record} />
      {record.source.kind === 'custom' ? (
        <>
          <CodeBlock label={words.html(record.source.code.html.length)} code={record.source.code.html} />
          <CodeBlock label={words.css} code={record.source.code.css} />
          <CodeBlock label={words.js} code={record.source.code.js} />
        </>
      ) : (
        <div style={{ fontSize: 11.5, color: TEXT_SECONDARY, marginTop: 10 }}>{words.presetNote}</div>
      )}
    </div>
  );
}
