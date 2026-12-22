/**
 * 就绪中心正文：顶部总状态一句话（可以开始 / 还差 N 项 / 检查中 / 体检接口不可用）+「重新体检」，下面体检全量项一项一行。
 * - 数据：useSetupChecklist（体检 30 秒一次，与开始页、就绪清单、诊断体检同一份缓存；带出全量项 items）+ useVoiceLink（语音链路，
 *   注在语音模型一行）→ readinessModel 的纯函数；「重新体检」= 让体检查询失效（invalidate），各处同步刷新。
 * - 视图拆成不碰 hook 的 ReadinessSummaryView / ReadinessPanelView（文案由调用方传入），单测直接调函数拿元素树。
 */
import { CheckCircleFilled, CloseCircleFilled, ExclamationCircleFilled, LoadingOutlined, ReloadOutlined } from '@ant-design/icons';
import { Button } from 'antd';
import { useQueryClient } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { PRECHECK_QUERY_KEY, useSetupChecklist } from '../../hooks/useSetupChecklist';
import { useVoiceDialect } from '../../hooks/useVoiceDialect';
import { useVoiceLink } from '../../hooks/useVoiceLink';
import { useMessages, type Messages } from '../../i18n/messages';
import { BG_CONTAINER, BORDER_SUBTLE, FONT_UTILITY, STATUS_CRITICAL, STATUS_OK, STATUS_WARNING, TEXT_PRIMARY, TEXT_SECONDARY } from '../../theme/tokens';
import { ReadinessRowView } from './ReadinessRow';
import { deriveReadinessOverall, deriveReadinessRows, readinessHeadline, type ReadinessOverall, type ReadinessRow } from './readinessModel';

type ReadinessWords = Messages['readiness'];

const OVERALL_ICON: Record<ReadinessOverall['kind'], { icon: ReactNode; color: string }> = {
  checking: { icon: <LoadingOutlined />, color: TEXT_SECONDARY },
  unavailable: { icon: <ExclamationCircleFilled />, color: STATUS_WARNING },
  blocked: { icon: <CloseCircleFilled />, color: STATUS_CRITICAL },
  pending: { icon: <ExclamationCircleFilled />, color: STATUS_WARNING },
  ready: { icon: <CheckCircleFilled />, color: STATUS_OK },
};

export interface ReadinessSummaryViewProps {
  t: ReadinessWords;
  overall: ReadinessOverall;
  /** 正常项 / 总项（体检还没到时不出这一句）。 */
  counts?: { ok: number; total: number };
  fetching: boolean;
  onRefresh: () => void;
}

/** 顶部总状态（纯视图）。 */
export function ReadinessSummaryView({ t, overall, counts, fetching, onRefresh }: ReadinessSummaryViewProps) {
  const meta = OVERALL_ICON[overall.kind];
  const sub =
    overall.kind === 'blocked'
      ? t.summary.blockedNames(overall.names)
      : overall.kind === 'unavailable'
        ? t.summary.unavailableHint
        : undefined;
  const foot = [counts !== undefined ? t.summary.counts(counts.ok, counts.total) : undefined, t.cadence].filter((part): part is string => part !== undefined).join(' · ');
  return (
    <div
      className="cpm-readiness-summary"
      data-kind={overall.kind}
      style={{ display: 'grid', gridTemplateColumns: '20px minmax(0, 1fr) auto', gap: 10, alignItems: 'start', padding: '12px 14px', borderRadius: 12, background: BG_CONTAINER, border: `1px solid ${BORDER_SUBTLE}` }}
    >
      <span aria-hidden style={{ color: meta.color, fontSize: 18, lineHeight: '22px', display: 'inline-flex', alignItems: 'center', height: 22 }}>
        {meta.icon}
      </span>
      <div style={{ minWidth: 0 }}>
        <div role="status" className="cpm-readiness-headline" style={{ fontSize: 15, fontWeight: 600, color: TEXT_PRIMARY, lineHeight: '22px' }}>
          {readinessHeadline(overall, t.summary)}
        </div>
        {sub !== undefined && <div style={{ fontSize: 12, color: overall.kind === 'blocked' ? STATUS_CRITICAL : TEXT_SECONDARY, lineHeight: 1.5, marginTop: 2 }}>{sub}</div>}
        <div style={{ fontSize: 11, color: TEXT_SECONDARY, fontFamily: FONT_UTILITY, marginTop: 4 }}>{foot}</div>
      </div>
      <Button size="small" icon={<ReloadOutlined />} loading={fetching} onClick={onRefresh} className="cpm-readiness-refresh">
        {t.refresh}
      </Button>
    </div>
  );
}

export interface ReadinessPanelViewProps extends Omit<ReadinessSummaryViewProps, 'counts'> {
  /** 体检还没到为 undefined。 */
  rows: readonly ReadinessRow[] | undefined;
  onNavigate: (href: string) => void;
}

/** 正文（纯视图）：总状态 + 一项一行。 */
export function ReadinessPanelView({ t, overall, rows, fetching, onRefresh, onNavigate }: ReadinessPanelViewProps) {
  const counts = rows !== undefined ? { ok: rows.filter((row) => row.state === 'ok').length, total: rows.length } : undefined;
  return (
    <div className="cpm-readiness" data-fetching={fetching ? '1' : undefined}>
      <ReadinessSummaryView t={t} overall={overall} fetching={fetching} onRefresh={onRefresh} {...(counts !== undefined ? { counts } : {})} />
      {rows !== undefined && rows.length > 0 && (
        <div className="cpm-readiness-rows" style={{ marginTop: 12 }}>
          {rows.map((row) => (
            <ReadinessRowView key={row.key} row={row} onNavigate={onNavigate} />
          ))}
        </div>
      )}
    </div>
  );
}

/** 正文（取数）：落点由抽屉处理（先关抽屉再跳）。 */
export function ReadinessPanel({ onNavigate }: { onNavigate: (href: string) => void }) {
  const m = useMessages();
  const queryClient = useQueryClient();
  const checklist = useSetupChecklist();
  const link = useVoiceLink();
  const voiceDialect = useVoiceDialect();
  const rows = checklist.items !== undefined ? deriveReadinessRows(checklist.items, m, { link, voiceDialect }) : undefined;
  const overall = deriveReadinessOverall({ rows, summary: checklist, error: checklist.error });
  const refresh = (): void => {
    void queryClient.invalidateQueries({ queryKey: PRECHECK_QUERY_KEY });
  };
  return <ReadinessPanelView t={m.readiness} overall={overall} rows={rows} fetching={checklist.isFetching} onRefresh={refresh} onNavigate={onNavigate} />;
}
