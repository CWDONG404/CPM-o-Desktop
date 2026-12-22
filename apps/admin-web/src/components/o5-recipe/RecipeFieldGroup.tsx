/**
 * 预览里的一组字段（MiniCPM-o 5.5 配方 / 提示词 / 路由器 / 不在可写范围）：组头勾选框 + 计数，逐字段「当前值 → 配方值 + 处理」。
 * 长文本（提示词）默认折叠三行可展开；配置文件锁定、拒绝写入的字段就地写明原因。
 */
import type { ReactNode } from 'react';
import { Checkbox, Space, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import type { O5RecipeFieldPreview, O5RecipeFieldStatus, O5RecipeGroup } from '../../types/api';
import { useLocale } from '../../i18n/locale';
import { useMessages } from '../../i18n/messages';
import { fieldLabel, valueText } from './recipeText';

const STATUS_COLORS: Record<O5RecipeFieldStatus, string> = {
  write: 'blue',
  same: 'default',
  'locked-file': 'gold',
  rejected: 'red',
};
/** 值单元格默认展示的行数（超出折叠，可展开）。 */
const VALUE_PREVIEW_ROWS = 3;
const FIELD_COLUMN_WIDTH = 200;
const STATUS_COLUMN_WIDTH = 150;

function ValueCell({ value, empty, expand, collapse }: { value: unknown; empty: string; expand: string; collapse: string }): ReactNode {
  const text = valueText(value);
  if (text === undefined) return <Typography.Text type="secondary">{empty}</Typography.Text>;
  return (
    <Typography.Paragraph
      style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all', marginBottom: 0, fontSize: 12 }}
      ellipsis={{ rows: VALUE_PREVIEW_ROWS, expandable: 'collapsible', symbol: (expanded: boolean) => (expanded ? collapse : expand) }}
    >
      {text}
    </Typography.Paragraph>
  );
}

export interface RecipeFieldGroupProps {
  group: O5RecipeGroup | 'other';
  fields: O5RecipeFieldPreview[];
  /** other 组不可勾选（只列出来供核对）。 */
  checked?: boolean;
  onToggle?: (checked: boolean) => void;
}

export function RecipeFieldGroup({ group, fields, checked, onToggle }: RecipeFieldGroupProps) {
  const t = useMessages().settings.o5Recipe;
  const locale = useLocale();
  const writable = fields.filter((field) => field.status === 'write').length;
  const columns: ColumnsType<O5RecipeFieldPreview> = [
    {
      key: 'field',
      title: t.columns.field,
      width: FIELD_COLUMN_WIDTH,
      render: (_, field) => (
        <Space direction="vertical" size={0}>
          <Typography.Text strong style={{ fontSize: 13 }}>
            {fieldLabel(field, locale)}
          </Typography.Text>
          <Typography.Text type="secondary" code style={{ fontSize: 11 }}>
            {field.path}
          </Typography.Text>
        </Space>
      ),
    },
    {
      key: 'current',
      title: t.columns.current,
      render: (_, field) => <ValueCell value={field.current} empty={t.emptyValue} expand={t.expand} collapse={t.collapse} />,
    },
    {
      key: 'next',
      title: t.columns.next,
      render: (_, field) => <ValueCell value={field.next} empty={t.emptyValue} expand={t.expand} collapse={t.collapse} />,
    },
    {
      key: 'status',
      title: t.columns.status,
      width: STATUS_COLUMN_WIDTH,
      render: (_, field) => (
        <Space direction="vertical" size={2}>
          <Tag color={STATUS_COLORS[field.status]} style={{ marginInlineEnd: 0 }}>
            {t.status[field.status]}
          </Tag>
          {field.status === 'locked-file' && (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {t.lockedFile(field.sourceFile ?? '')}
            </Typography.Text>
          )}
          {field.status === 'rejected' && field.rejectCode !== undefined && (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {t.rejectReasons[field.rejectCode]}
              {field.reason !== undefined ? `：${field.reason}` : ''}
            </Typography.Text>
          )}
        </Space>
      ),
    },
  ];
  const title = (
    <Space size={8} wrap>
      {group !== 'other' && onToggle !== undefined ? (
        <Checkbox checked={checked === true} disabled={writable === 0} onChange={(event) => onToggle(event.target.checked)} data-group={group}>
          <Typography.Text strong>{t.groups[group]}</Typography.Text>
        </Checkbox>
      ) : (
        <Typography.Text strong>{t.groups[group]}</Typography.Text>
      )}
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        {t.groupHints[group]} · {t.groupCounts(writable, fields.length)}
      </Typography.Text>
    </Space>
  );
  return (
    <div style={{ marginBottom: 16 }} data-recipe-group={group}>
      <div style={{ marginBottom: 8 }}>{title}</div>
      <Table<O5RecipeFieldPreview> size="small" rowKey="path" columns={columns} dataSource={fields} pagination={false} bordered />
    </div>
  );
}
