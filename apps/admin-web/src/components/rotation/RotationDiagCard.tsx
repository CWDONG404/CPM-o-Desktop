/**
 * 诊断「前后台交互」页的记忆延续小卡：当前会话的阶段 / 第 N 段 / 上下文占用 / 本段时长（每 3 秒刷新）+ 「立即压缩并切换」。
 * 数据 GET /sessions/current/rotation（TanStack Query，插件未装载 503 → 「功能未就绪」；没有活跃会话 → data=null）；
 * 触发 POST /sessions/current/rotation/trigger：accepted=false 仍 200，用 reason 提示原因（不是失败）。
 * IA 1015 · 09：「立即压缩并切换」作用于当前会话，点了先确认（Popconfirm）再发；未开启时给真实路径（设置 › 对话 › 会话切换与记忆）
 * 和直达开关的入口（openSettings('?ns=rotation&field=enabled')，弹窗落到对话组并高亮该行）。
 * 文案全部走 i18n（rotation 域）；界面只说「第 N 段」「整理记忆」，不出现内部阶段名。
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Card, Popconfirm, Typography, message } from 'antd';
import { CURRENT_SESSION, getRotationStatus, triggerRotation } from '../../api/rotation';
import { formatClock, formatDurationShort } from '../../api/sessions';
import { useMessages } from '../../i18n/messages';
import { openSettings } from '../../store/settingsModal';
import { rotationPercent } from '../../store/rotation';
import { FONT_UTILITY, TEXT_SECONDARY } from '../../theme/tokens';

/** 状态卡刷新周期（任务要求 3 秒）。 */
const STATUS_REFRESH_MS = 3_000;
export const ROTATION_STATUS_QUERY_KEY = ['rotation', 'status', CURRENT_SESSION] as const;
/** 未开启时「去打开」的深链：会话切换开关（rotation 并在设置「对话」组，常用档 → 行高亮）。 */
export const ROTATION_SWITCH_QUERY = '?ns=rotation&field=enabled';

type DiagWords = ReturnType<typeof useMessages>['rotation']['diag'];

export interface RotationTriggerViewProps {
  words: Pick<DiagWords, 'trigger' | 'triggerConfirmTitle' | 'triggerConfirm' | 'triggerConfirmOk'>;
  cancelText: string;
  pending: boolean;
  /** 确认后才调用（按钮本身不直接触发）。 */
  onConfirm: () => void;
}

/** 「立即压缩并切换」按钮 + 确认框（纯 props；单测直接调用拿元素树）。 */
export function RotationTriggerView({ words, cancelText, pending, onConfirm }: RotationTriggerViewProps) {
  return (
    <Popconfirm
      title={words.triggerConfirmTitle}
      description={<div style={{ maxWidth: 320, fontSize: 12.5, lineHeight: 1.6 }}>{words.triggerConfirm}</div>}
      okText={words.triggerConfirmOk}
      cancelText={cancelText}
      placement="bottomRight"
      onConfirm={onConfirm}
      disabled={pending}
    >
      <Button size="small" className="cpm-rotation-trigger" loading={pending}>
        {words.trigger}
      </Button>
    </Popconfirm>
  );
}

export function RotationTriggerButton() {
  const m = useMessages();
  const words = m.rotation.diag;
  const queryClient = useQueryClient();
  const trigger = useMutation({
    mutationFn: () => triggerRotation(CURRENT_SESSION),
    onSuccess: (result) => {
      if (result.accepted) void message.success(words.accepted);
      else void message.info(words.rejected(result.reason ?? ''));
      void queryClient.invalidateQueries({ queryKey: ROTATION_STATUS_QUERY_KEY });
    },
    onError: (error) => void message.error(words.requestFailed(error instanceof Error ? error.message : String(error))),
  });
  return <RotationTriggerView words={words} cancelText={m.common.cancel} pending={trigger.isPending} onConfirm={() => trigger.mutate()} />;
}

export function RotationDiagCard() {
  const m = useMessages().rotation;
  const words = m.diag;
  const status = useQuery({
    queryKey: ROTATION_STATUS_QUERY_KEY,
    queryFn: () => getRotationStatus(CURRENT_SESSION),
    refetchInterval: STATUS_REFRESH_MS,
    retry: false,
  });
  const view = status.data ?? null;
  let body: React.ReactNode;
  if (status.isError) {
    body = <Typography.Text type="secondary" style={{ fontSize: 12 }}>{words.unavailable}</Typography.Text>;
  } else if (view === null) {
    body = <Typography.Text type="secondary" style={{ fontSize: 12 }}>{status.isLoading ? '…' : words.noSession}</Typography.Text>;
  } else if (!view.enabled) {
    body = (
      <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {words.disabled}
        </Typography.Text>
        <Button type="link" size="small" className="cpm-rotation-open-switch" style={{ padding: 0, height: 'auto', fontSize: 12 }} onClick={() => openSettings(ROTATION_SWITCH_QUERY)}>
          {words.openSwitch}
        </Button>
      </span>
    );
  } else {
    const rows: Array<[string, string]> = [
      [words.phase, m.phase[view.phase]],
      [words.generation, words.generationValue(view.generation)],
      [words.ratio, `${rotationPercent(view.ratio)}%`],
      [words.elapsed, formatDurationShort(view.elapsedSec * 1000)],
      [words.strategy, m.strategy[view.strategy]],
      [words.lastSwitch, view.lastSwitchAt !== undefined ? formatClock(view.lastSwitchAt) : words.never],
    ];
    body = (
      <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '6px 14px', fontSize: 12.5 }}>
        {rows.map(([label, value]) => (
          <RowPair key={label} label={label} value={value} />
        ))}
      </div>
    );
  }
  return (
    <Card size="small" title={words.title} extra={<Typography.Text type="secondary" style={{ fontSize: 12 }}>{words.refreshHint}</Typography.Text>}>
      {body}
    </Card>
  );
}

function RowPair({ label, value }: { label: string; value: string }) {
  return (
    <>
      <span style={{ color: TEXT_SECONDARY }}>{label}</span>
      <span style={{ fontFamily: FONT_UTILITY }}>{value}</span>
    </>
  );
}
