/**
 * 就绪中心的一行（一项体检）：
 *   [状态点] 名称 [必需] 状态短词 ……………… [去处理 ›]
 *            一句话状态（体检 detail，最多两行，悬停看全文）
 *            当前链路：已连接（只有语音模型一行）
 *            [✓ claude 2.1 · ACP] …（子智能体一行：各 CLI 胶囊，与就绪清单同一个 AgentChips）
 *            [一键动作]（语音转写没就绪：AsrQuickEnable——开启 / 改用本机 / 下载 / 重试，与就绪清单同一个组件）
 * - 有落点的行整行可点（role=button + Enter / 空格），右侧按钮同一动作；落点由调用方处理（关抽屉再跳设置深链）。
 * - 状态短词走 common.status（正常 / 待处理 / 未配置 / 未开启），与诊断体检同词；off 是「配置关闭」，不当问题报。
 * - 颜色全部走 theme/tokens；「必需」Tag 用 antd 预置 red（同就绪清单：别换 volcano，和陶土强调色撞色）。
 */
import type { KeyboardEvent, ReactNode } from 'react';
import { CheckCircleFilled, CloseCircleFilled, ExclamationCircleFilled, MinusCircleOutlined, RightOutlined } from '@ant-design/icons';
import { Button, Tag } from 'antd';
import { useMessages } from '../../i18n/messages';
import { BORDER_SUBTLE, FONT_UTILITY, STATUS_CRITICAL, STATUS_OK, STATUS_WARNING, TEXT_PRIMARY, TEXT_SECONDARY } from '../../theme/tokens';
import { AsrQuickEnable } from '../setup/AsrQuickEnable';
import { AgentChips } from '../setup/SetupChecklist';
import type { PrecheckRowState } from './precheckItems';
import type { ReadinessRow } from './readinessModel';

/** 状态点图标与颜色（与语言无关）。 */
export const READINESS_STATE_ICON: Record<PrecheckRowState, { icon: ReactNode; color: string }> = {
  ok: { icon: <CheckCircleFilled />, color: STATUS_OK },
  off: { icon: <MinusCircleOutlined />, color: TEXT_SECONDARY },
  warn: { icon: <ExclamationCircleFilled />, color: STATUS_WARNING },
  fail: { icon: <CloseCircleFilled />, color: STATUS_CRITICAL },
};

/** 按钮档次：缺失 = 主按钮；待处理 / 未开启 = 普通；正常（多是「查看配置」）= 文字链。 */
function actionType(state: PrecheckRowState): 'primary' | 'default' | 'link' {
  if (state === 'fail') return 'primary';
  return state === 'ok' ? 'link' : 'default';
}

export function ReadinessRowView({ row, onNavigate }: { row: ReadinessRow; onNavigate: (href: string) => void }) {
  const m = useMessages();
  const meta = READINESS_STATE_ICON[row.state];
  const stateText = m.common.status[row.state];
  const href = row.href;
  const go = (): void => {
    if (href !== undefined) onNavigate(href);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.target !== event.currentTarget) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      go();
    }
  };
  return (
    <div
      className="cpm-readiness-row"
      data-key={row.key}
      data-state={row.state}
      {...(href !== undefined ? { role: 'button', tabIndex: 0, onClick: go, onKeyDown } : {})}
      style={{
        display: 'grid',
        gridTemplateColumns: '16px minmax(0, 1fr) auto',
        gap: 10,
        alignItems: 'start',
        padding: '10px 0',
        borderTop: `1px solid ${BORDER_SUBTLE}`,
        cursor: href !== undefined ? 'pointer' : 'default',
        textAlign: 'left',
      }}
    >
      <span aria-label={stateText} className="cpm-readiness-dot" style={{ color: meta.color, fontSize: 14, lineHeight: '20px', display: 'inline-flex', alignItems: 'center', height: 20 }}>
        {meta.icon}
      </span>
      <div style={{ minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 13, fontWeight: 500, color: TEXT_PRIMARY, lineHeight: '20px' }}>
          <span className="cpm-readiness-label">{row.label}</span>
          {row.required && row.state !== 'ok' && (
            <Tag color="red" style={{ margin: 0, lineHeight: '16px', fontSize: 10.5 }}>
              {m.common.required}
            </Tag>
          )}
          <span className="cpm-readiness-state" style={{ fontSize: 11, color: meta.color, fontFamily: FONT_UTILITY, fontWeight: 400 }}>
            {stateText}
          </span>
        </div>
        {row.detail !== '' && (
          <div
            className="cpm-readiness-detail"
            title={row.detail}
            style={{ fontSize: 12, color: TEXT_SECONDARY, lineHeight: 1.5, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden', wordBreak: 'break-word' }}
          >
            {row.detail}
          </div>
        )}
        {row.link !== undefined && (
          <div className="cpm-readiness-link" style={{ fontSize: 11.5, color: row.linkAttention === true ? STATUS_WARNING : TEXT_SECONDARY, fontFamily: FONT_UTILITY, lineHeight: 1.5, marginTop: 2 }}>
            {row.link}
          </div>
        )}
        {row.agents !== undefined && row.agents.length > 0 && <AgentChips agents={row.agents} />}
        {row.key === 'asr' && row.state !== 'ok' && <AsrQuickEnable rowState={row.state} />}
      </div>
      {href !== undefined ? (
        <Button
          size="small"
          type={actionType(row.state)}
          className="cpm-readiness-action"
          style={row.state === 'ok' ? { paddingInline: 0 } : undefined}
          onClick={(event) => {
            event.stopPropagation();
            go();
          }}
        >
          {row.actionLabel} <RightOutlined style={{ fontSize: 10 }} />
        </Button>
      ) : (
        <span />
      )}
    </div>
  );
}
