/**
 * 前台委派动作标记（对话流里一行小芯片，落在动作发生的时刻）：沿用 0.2.10「已转入后台任务」芯片的样式——
 * 胶囊 · 图标 · 一行字、溢出省略。「已补充到任务「X」：…」「查询了任务「X」的进度 · <进度句>」「已取消任务「X」」……
 * 文案拼装在 store/delegationActions.ts（actionChipText，可单测）；新建任务不出这一行（过程组组头即标记）。
 * 只读：不是按钮、不展开；全文（含进度句）在 title 里，读屏走 role=note + aria-label；相邻同类合并后尾部「×N」。
 */
import {
  ExclamationCircleOutlined,
  FieldTimeOutlined,
  InfoCircleOutlined,
  MessageOutlined,
  PlusCircleOutlined,
  StopOutlined,
  ToolOutlined,
} from '@ant-design/icons';
import { Tag } from 'antd';
import type { DelegationActionKind } from '@cpmo/protocol';
import { useMessages } from '../../i18n/messages';
import type { ActivityAction } from '../../store/activity';
import { actionChipText } from '../../store/delegationActions';
import { ACCENT, BORDER_SUBTLE, FONT_UTILITY, STATUS_WARNING, SURFACE_SUBTLE, TEXT_PRIMARY, TEXT_SECONDARY } from '../../theme/tokens';

const ICONS: Record<DelegationActionKind, typeof ToolOutlined> = {
  new: ToolOutlined,
  append: PlusCircleOutlined,
  answer: MessageOutlined,
  cancel: StopOutlined,
  query: FieldTimeOutlined,
  rejected: ExclamationCircleOutlined,
  unqueried: InfoCircleOutlined,
};

/** 没转过去 / 没去查：图标用提醒色（文字本身已说清，颜色只是辅助）。 */
const WARN: ReadonlySet<DelegationActionKind> = new Set(['rejected', 'unqueried']);

/** 真正由前台 MiniCPM-o 5.5 发起的委派动作（unqueried = 前台没去查、系统补报，不算前台调用）。 */
const FOREGROUND: ReadonlySet<DelegationActionKind> = new Set(['new', 'append', 'answer', 'cancel', 'query', 'rejected']);

export function DelegationActionChip({ item, titleOf }: { item: ActivityAction; titleOf?: (delegationId: string) => string | undefined }) {
  const words = useMessages().activity.actions;
  const { label, reply } = actionChipText(item, words, titleOf);
  const repeat = item.repeat !== undefined && item.repeat > 1 ? words.repeat(item.repeat) : undefined;
  // 悬停 / 读屏给全文：任务名不截短（芯片里放不下的部分在这里看）
  const whole = actionChipText(item, words, titleOf, Number.POSITIVE_INFINITY).label;
  const full = [whole, reply, repeat].filter((part): part is string => part !== undefined && part !== '').join(' · ');
  const Icon = ICONS[item.action] ?? ToolOutlined;
  return (
    <div
      role="note"
      aria-label={words.aria(full)}
      title={full}
      className="cpm-action-chip"
      data-action={item.action}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 6, maxWidth: '100%', padding: '3px 10px', borderRadius: 999, border: `1px solid ${BORDER_SUBTLE}`, background: SURFACE_SUBTLE, fontSize: 12, lineHeight: '18px', color: TEXT_PRIMARY }}
    >
      <Icon aria-hidden style={{ fontSize: 12, flex: 'none', color: WARN.has(item.action) ? STATUS_WARNING : TEXT_SECONDARY }} />
      <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {label}
        {reply !== undefined && <span style={{ color: TEXT_SECONDARY }}> · {reply}</span>}
      </span>
      {repeat !== undefined && <span style={{ flex: 'none', color: TEXT_SECONDARY, fontFamily: FONT_UTILITY, fontSize: 11 }}>{repeat}</span>}
      {FOREGROUND.has(item.action) && (
        <Tag style={{ flex: 'none', fontSize: 10, lineHeight: '16px', marginInlineEnd: 0, padding: '0 4px', color: ACCENT, borderColor: ACCENT, background: 'transparent' }}>
          {words.originFrontend}
        </Tag>
      )}
    </div>
  );
}
