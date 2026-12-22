/**
 * 选择预设画布：单选=点即提交；多选=勾选后「提交选择」。提交后置灰并保留选中痕迹。
 * 提交经 onSubmit 上行（canvas.event final=true → 归属任务 mailbox），payload 带 id 与 label
 * （后台模型直接读 label，免 id 映射）。
 */
import React from 'react';
import { Button } from 'antd';
import { CheckOutlined } from '@ant-design/icons';
import { ACCENT, ACCENT_SOFT_BG, BG_CONTAINER, BORDER_SUBTLE, SURFACE_SUBTLE, TEXT_PRIMARY, TEXT_SECONDARY } from '../../../theme/tokens';

export interface SelectionCanvasProps {
  data: unknown;
  /** 已提交（服务端 state=submitted 回灌 / 本地乐观）。 */
  submitted: boolean;
  /** 已提交时展示的既往选择（lastEvent payload 回灌；缺省不高亮）。 */
  submittedIds?: string[];
  onSubmit?: (result: { selected: string[]; labels: string[] }) => void;
}

interface SelectionOption {
  id: string;
  label: string;
  description?: string;
  emoji?: string;
}

interface SelectionData {
  mode: 'single' | 'multiple';
  options: SelectionOption[];
  maxSelect?: number;
}

function normalizeSelection(raw: unknown): SelectionData | null {
  if (raw === null || typeof raw !== 'object') return null;
  const value = raw as { mode?: unknown; options?: unknown; maxSelect?: unknown };
  if (!Array.isArray(value.options)) return null;
  const options = value.options.filter(
    (option): option is SelectionOption =>
      option !== null &&
      typeof option === 'object' &&
      typeof (option as { id?: unknown }).id === 'string' &&
      typeof (option as { label?: unknown }).label === 'string',
  );
  if (options.length === 0) return null;
  return {
    mode: value.mode === 'multiple' ? 'multiple' : 'single',
    options,
    ...(typeof value.maxSelect === 'number' ? { maxSelect: value.maxSelect } : {}),
  };
}

export function SelectionCanvas({ data, submitted, submittedIds, onSubmit }: SelectionCanvasProps) {
  const selection = React.useMemo(() => normalizeSelection(data), [data]);
  const [picked, setPicked] = React.useState<ReadonlySet<string>>(new Set());
  if (selection === null) {
    return <div style={{ fontSize: 12, color: TEXT_SECONDARY, padding: '12px 4px' }}>选择数据不完整（需要 options:[{'{'}id,label{'}'}]）。</div>;
  }
  const { mode, options, maxSelect } = selection;
  const activeIds = submitted ? new Set(submittedIds ?? []) : picked;

  const submit = (ids: string[]): void => {
    if (submitted || onSubmit === undefined) return;
    const labels = ids.map((id) => options.find((option) => option.id === id)?.label ?? id);
    onSubmit({ selected: ids, labels });
  };

  const toggle = (id: string): void => {
    if (submitted) return;
    if (mode === 'single') {
      setPicked(new Set([id]));
      submit([id]);
      return;
    }
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else if (maxSelect === undefined || next.size < maxSelect) next.add(id);
      return next;
    });
  };

  return (
    <div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 8 }}>
        {options.map((option) => {
          const on = activeIds.has(option.id);
          return (
            <button
              key={option.id}
              type="button"
              onClick={() => toggle(option.id)}
              disabled={submitted}
              style={{
                textAlign: 'left',
                border: `1px solid ${on ? ACCENT : BORDER_SUBTLE}`,
                background: on ? ACCENT_SOFT_BG : BG_CONTAINER,
                borderRadius: 10,
                padding: '10px 12px',
                cursor: submitted ? 'default' : 'pointer',
                opacity: submitted && !on ? 0.55 : 1,
                font: 'inherit',
                display: 'flex',
                gap: 8,
                alignItems: 'flex-start',
                minWidth: 0,
              }}
            >
              {option.emoji !== undefined && <span style={{ fontSize: 18, lineHeight: '22px', flex: 'none' }}>{option.emoji}</span>}
              <span style={{ minWidth: 0 }}>
                <span style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, color: TEXT_PRIMARY, fontWeight: on ? 500 : 400 }}>
                  {option.label}
                  {on && <CheckOutlined style={{ color: ACCENT, fontSize: 11 }} />}
                </span>
                {option.description !== undefined && (
                  <span style={{ display: 'block', fontSize: 11.5, color: TEXT_SECONDARY, marginTop: 2 }}>{option.description}</span>
                )}
              </span>
            </button>
          );
        })}
      </div>
      {mode === 'multiple' && !submitted && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 10 }}>
          <Button type="primary" size="small" disabled={picked.size === 0} onClick={() => submit([...picked])}>
            提交选择{picked.size > 0 ? `（${picked.size}）` : ''}
          </Button>
          {maxSelect !== undefined && <span style={{ fontSize: 11, color: TEXT_SECONDARY }}>最多选 {maxSelect} 项</span>}
        </div>
      )}
      {submitted && (
        <div style={{ marginTop: 8, fontSize: 11.5, color: TEXT_SECONDARY, background: SURFACE_SUBTLE, borderRadius: 6, padding: '4px 8px', display: 'inline-block' }}>
          已提交，后台处理中
        </div>
      )}
    </div>
  );
}
