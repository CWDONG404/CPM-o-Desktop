/**
 * 结束会话确认：后台仍有任务在跑时必选其一——
 * - 「让后台做完」：断开前发 session.end{keepBackground:true}，服务端不取消本会话的委派，
 *   任务继续跑完并正常落库（结果进「任务」「成果」）；
 * - 「停止后台任务」：逐个 POST /delegations/:id/stop 后再结束（session.end 不带保留后台）。
 * 无进行中任务则直接结束（调用方不弹窗；弹窗内也按普通结束处理）。
 * 「按选择决定做什么」在 endSessionPlan（纯函数，无 DOM 单测）；对话页与会话舱共用本弹窗与 runningDelegations。
 */
import { useState } from 'react';
import { Modal, Typography } from 'antd';
import type { DelegationUpdateMessage } from '@cpmo/protocol';
import { stopDelegation } from '../../api/admin';
import { isStoppableDelegation } from '../../store/taskStop';
import { useMessages } from '../../i18n/messages';
import { ACCENT, ACCENT_SOFT_BG, BG_LAYOUT, BORDER_SUBTLE, SURFACE_RAISED, TEXT_SECONDARY } from '../../theme/tokens';

export type EndSessionChoice = 'continue' | 'stop';

/**
 * 进行中的委派（queued / running）——结束会话时要二选一的就是这些。与停止按钮可点同一口径
 * （store/taskStop.isStoppableDelegation）：cancelling 已在停止中，既不用再停，也谈不上「让后台做完」。
 */
export function isActiveDelegation(item: Pick<DelegationUpdateMessage, 'status'>): boolean {
  return isStoppableDelegation(item.status);
}

/** 从委派列表里挑出进行中的（对话页右栏计数 / 结束弹窗 / 会话舱「断开」共用同一口径）。 */
export function runningDelegations(list: readonly DelegationUpdateMessage[]): DelegationUpdateMessage[] {
  return list.filter(isActiveDelegation);
}

/** 结束会话的执行计划：先停哪些委派、断开时是否让服务端保留后台。 */
export interface EndSessionPlan {
  stopIds: string[];
  keepBackground: boolean;
}

/**
 * 按选择决定结束会话做什么：
 * - 有进行中任务 + 停止 → 停掉全部进行中任务，普通结束（keepBackground=false）；
 * - 有进行中任务 + 让后台做完 → 一个都不停，断开时让服务端保留后台（keepBackground=true）；
 * - 没有进行中任务 → 什么都不停，普通结束。
 */
export function endSessionPlan(choice: EndSessionChoice, running: readonly DelegationUpdateMessage[]): EndSessionPlan {
  if (running.length === 0) return { stopIds: [], keepBackground: false };
  if (choice === 'stop') return { stopIds: running.map((item) => item.delegationId), keepBackground: false };
  return { stopIds: [], keepBackground: true };
}

function Option({ on, title, detail, onClick }: { on: boolean; title: string; detail: string; onClick: () => void }) {
  return (
    <div
      role="radio"
      aria-checked={on}
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') onClick();
      }}
      style={{ display: 'flex', gap: 12, alignItems: 'flex-start', border: `1px solid ${on ? ACCENT : BORDER_SUBTLE}`, borderRadius: 12, padding: '12px 14px', marginBottom: 8, background: on ? ACCENT_SOFT_BG : BG_LAYOUT, cursor: 'pointer' }}
    >
      <span aria-hidden style={{ width: 16, height: 16, borderRadius: '50%', border: `1.5px solid ${on ? ACCENT : BORDER_SUBTLE}`, background: SURFACE_RAISED, flex: 'none', marginTop: 2, position: 'relative' }}>
        {on && <span style={{ position: 'absolute', inset: 3, borderRadius: '50%', background: ACCENT }} />}
      </span>
      <div>
        <div style={{ fontSize: 13.5, fontWeight: 600, marginBottom: 2 }}>{title}</div>
        <div style={{ fontSize: 12, color: TEXT_SECONDARY, lineHeight: 1.55 }}>{detail}</div>
      </div>
    </div>
  );
}

export function EndSessionModal({
  open,
  running,
  zIndex,
  onCancel,
  onEnd,
}: {
  open: boolean;
  /** 进行中的后台任务（queued/running）。 */
  running: DelegationUpdateMessage[];
  /** 弹层层级（缺省 antd Modal 默认 1000；从会话舱打开时要压过舱本身的层级）。 */
  zIndex?: number;
  onCancel(): void;
  /** 真正断开（调用方执行 store.disconnect(options)；keepBackground=true 即选了「让后台做完」）。 */
  onEnd(options: { keepBackground: boolean }): void;
}) {
  const m = useMessages();
  const t = m.chat.endSession;
  const [choice, setChoice] = useState<EndSessionChoice>('continue');
  const [busy, setBusy] = useState(false);
  const hasRunning = running.length > 0;

  const confirm = async (): Promise<void> => {
    const plan = endSessionPlan(choice, running);
    setBusy(true);
    try {
      // 停止失败（已结束 / 网络错）不挡结束：照常断开（不保留后台），服务端按普通结束兜底取消未完成的任务
      if (plan.stopIds.length > 0) await Promise.allSettled(plan.stopIds.map((id) => stopDelegation(id)));
    } finally {
      setBusy(false);
    }
    onEnd({ keepBackground: plan.keepBackground });
  };

  return (
    <Modal
      open={open}
      title={<span style={{ fontSize: 18 }}>{t.title}</span>}
      onCancel={onCancel}
      onOk={() => void confirm()}
      okText={hasRunning ? (choice === 'continue' ? t.okContinue : t.okStop) : t.okPlain}
      okButtonProps={{ danger: choice === 'stop', loading: busy }}
      cancelText={m.common.cancel}
      width={520}
      zIndex={zIndex}
      destroyOnHidden
    >
      <Typography.Paragraph type="secondary" style={{ fontSize: 13, marginBottom: 14 }}>
        {t.body}
        {hasRunning && (
          <>
            {t.stillRunningPrefix}
            <b style={{ color: 'inherit' }}>{t.runningTasks(running.length)}</b>
            {t.stillRunningSuffix(running.map((item) => item.summary).join(t.listSeparator))}
          </>
        )}
      </Typography.Paragraph>
      {hasRunning && (
        <>
          <Option
            on={choice === 'continue'}
            title={t.continueTitle}
            detail={t.continueDetail}
            onClick={() => setChoice('continue')}
          />
          <Option on={choice === 'stop'} title={t.stopTitle} detail={t.stopDetail} onClick={() => setChoice('stop')} />
        </>
      )}
    </Modal>
  );
}
