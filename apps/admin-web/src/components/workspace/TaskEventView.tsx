/**
 * 后台任务中间消息的只读渲染件（任务页输出流 / 活动流紧凑行 / 委派展开面板 / 回放页任务过程共用）：
 * - TaskEventKindPill：类别徽标（文字 + 色，不只靠颜色——UI 规范 §6.2）；
 * - TaskEventBody：正文——思考默认折叠弱化，工具调用 / 结果原样保留（YAML / JSON 摘要），其余按 Markdown；
 *   自带卡片（后台搜索命中结构化结果）随行渲染；
 * - ThinkFold：思考折叠块（模型思考 transcript.think 与任务的 thinking 消息共用）。
 * 类别口径在纯数据层 taskEvents.ts。
 */
import { useState } from 'react';
import { BulbOutlined, DownOutlined, UpOutlined } from '@ant-design/icons';
import { useMessages } from '../../i18n/messages';
import { CollapsibleText } from '../CollapsibleText';
import { CardRenderer } from './CardRenderer';
import { taskEventLabel, taskEventStyle, type TaskEventLike, type TaskEventTone } from './taskEvents';
import {
  ACCENT,
  ACCENT_SOFT_BG,
  BG_CONTAINER,
  BORDER_SUBTLE,
  FONT_UTILITY,
  STATUS_OK,
  STATUS_WARNING,
  SURFACE_SUBTLE,
  TEXT_SECONDARY,
  statusTint,
} from '../../theme/tokens';

/** 徽标色（字 / 底 / 边）：工具=执行橙、结果=推理蓝、子 Agent=紫（Okabe-Ito 子集，避开状态色相）。 */
const TONES: Record<TaskEventTone, { color: string; background: string; border?: string }> = {
  neutral: { color: TEXT_SECONDARY, background: SURFACE_SUBTLE },
  tool: { color: '#8a5a00', background: statusTint('warning', '#FBF0D6') },
  result: { color: '#0072b2', background: 'rgba(0, 114, 178, 0.1)' },
  warning: { color: STATUS_WARNING, background: statusTint('warning', '#FDF4E3') },
  accent: { color: ACCENT, background: ACCENT_SOFT_BG },
  weak: { color: TEXT_SECONDARY, background: 'transparent', border: `1px dashed ${BORDER_SUBTLE}` },
  agent: { color: '#6b4fa0', background: 'rgba(107, 79, 160, 0.1)' },
  ok: { color: STATUS_OK, background: statusTint('ok', '#EAF6EE') },
};

export function TaskEventKindPill({ kind, size = 11 }: { kind: string; size?: number }) {
  const labels = useMessages().activity.taskKinds;
  const tone = TONES[taskEventStyle(kind).tone];
  return (
    <span
      className="cpm-task-kind"
      data-kind={kind}
      style={{
        fontSize: size,
        lineHeight: '16px',
        padding: '1px 7px',
        borderRadius: 999,
        background: tone.background,
        color: tone.color,
        border: tone.border ?? '1px solid transparent',
        flex: 'none',
        whiteSpace: 'nowrap',
      }}
    >
      {taskEventLabel(kind, labels)}
    </span>
  );
}

/** 一行预览：压掉换行与连续空白；进行中取尾部（最新的在后面）。 */
function previewOf(text: string, tail: boolean, max = 120): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  return tail ? `…${flat.slice(-max)}` : `${flat.slice(0, max)}…`;
}

export function ThinkFold({
  text,
  live = false,
  fontSize = 12,
  defaultOpen = false,
  showLabel = true,
}: {
  text: string;
  /** 仍在流式到达（对话页实时思考）：标签换「思考中…」，折叠预览取尾部。 */
  live?: boolean;
  fontSize?: number;
  defaultOpen?: boolean;
  /** 显示「思考」字样（任务过程行前面已有类别徽标时不再重复）。 */
  showLabel?: boolean;
}) {
  const words = useMessages().activity.think;
  const [open, setOpen] = useState(defaultOpen);
  const preview = previewOf(text, live);
  return (
    <div className="cpm-think-fold" style={{ borderLeft: `2px solid ${BORDER_SUBTLE}`, paddingLeft: 8, color: TEXT_SECONDARY, fontSize, minWidth: 0 }}>
      <button
        type="button"
        aria-expanded={open}
        aria-label={open ? words.collapse : words.expand}
        onClick={() => setOpen((prev) => !prev)}
        style={{ font: 'inherit', border: 0, background: 'transparent', padding: 0, cursor: 'pointer', color: TEXT_SECONDARY, display: 'inline-flex', alignItems: 'center', gap: 6, fontSize, maxWidth: '100%' }}
      >
        <BulbOutlined style={{ fontSize: Math.max(fontSize - 1, 10) }} />
        {(showLabel || live) && <span>{live ? words.live : words.label}</span>}
        <span style={{ fontFamily: FONT_UTILITY, fontSize: Math.max(fontSize - 1, 10), opacity: 0.75 }}>{words.chars(text.length)}</span>
        {open ? <UpOutlined style={{ fontSize: 9 }} /> : <DownOutlined style={{ fontSize: 9 }} />}
      </button>
      {open ? (
        <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', lineHeight: 1.6, marginTop: 2 }}>
          {text}
          {live && <span className="cpm-typing-caret" aria-hidden />}
        </div>
      ) : (
        preview !== '' && <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', opacity: 0.8, lineHeight: 1.6 }}>{preview}</div>
      )}
    </div>
  );
}

export function TaskEventBody({
  event,
  fontSize,
  color,
  lines = 4,
  chars = 240,
  fadeTo = BG_CONTAINER,
  resolveCard,
}: {
  event: TaskEventLike;
  fontSize?: number;
  color?: string;
  lines?: number;
  chars?: number;
  /** 折叠渐隐目标色（= 所在容器底色）。 */
  fadeTo?: string;
  /** 卡片实时态换取（交互卡点选后 card.update 刷新；缺省原样渲染）。 */
  resolveCard?: (card: unknown) => unknown;
}) {
  const style = taskEventStyle(event.kind);
  return (
    <div style={{ minWidth: 0 }}>
      {style.folded ? (
        <ThinkFold text={event.content} fontSize={fontSize ?? 12} showLabel={false} />
      ) : (
        <CollapsibleText text={event.content} fontSize={fontSize} color={color} lines={lines} chars={chars} markdown={style.markdown} fadeTo={fadeTo} />
      )}
      {event.card !== undefined ? <CardRenderer card={resolveCard !== undefined ? resolveCard(event.card) : event.card} /> : null}
    </div>
  );
}
