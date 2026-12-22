/**
 * 引导向导 · 最后一步 完成页：现在的就绪情况（清单卡，不可收起）+ 一句话摘要 + 「开始使用」「去设置页」。
 * 体检 refetch 与 markDone 由向导页在进入本步时触发（本组件只负责呈现）。文案走 useMessages()（m.onboarding.finish / m.setup）。
 */
import { Button, Typography } from 'antd';
import { useMessages } from '../../../i18n/messages';
import { SetupChecklist } from '../../setup/SetupChecklist';
import { describeSetupSummary, type SetupSummary } from '../../setup/setupModel';
import { FONT_DISPLAY, STATUS_OK, STATUS_WARNING, TEXT_PRIMARY, TEXT_SECONDARY } from '../../../theme/tokens';

export interface FinishStepProps {
  summary: SetupSummary;
  onStart: () => void;
  onSettings: () => void;
}

function summaryColor(summary: SetupSummary): string {
  if (!summary.loaded) return TEXT_SECONDARY;
  if (!summary.readyToStart) return STATUS_WARNING;
  return summary.attention.length === 0 ? STATUS_OK : TEXT_PRIMARY;
}

export function FinishStep({ summary, onStart, onSettings }: FinishStepProps) {
  const m = useMessages();
  const f = m.onboarding.finish;
  const ready = summary.loaded && summary.readyToStart;
  return (
    <div className="cpm-onboarding-finish">
      <Typography.Title level={3} style={{ fontFamily: FONT_DISPLAY, fontWeight: 500, fontSize: 24, margin: '0 0 6px', color: TEXT_PRIMARY }}>
        {ready ? f.titleReady : f.titlePending}
      </Typography.Title>
      <Typography.Paragraph style={{ color: summaryColor(summary), fontSize: 13.5, marginBottom: 18 }}>{describeSetupSummary(summary, m.setup)}</Typography.Paragraph>
      <SetupChecklist summary={summary} variant="card" collapsible={false} title={f.checklistTitle} />
      <Typography.Paragraph style={{ color: TEXT_SECONDARY, fontSize: 12.5, margin: '14px 0 0' }}>{f.note}</Typography.Paragraph>
      <div style={{ display: 'flex', gap: 10, justifyContent: 'center', marginTop: 24 }}>
        <Button type="primary" size="large" onClick={onStart} style={{ minWidth: 140 }}>
          {f.start}
        </Button>
        <Button size="large" onClick={onSettings}>
          {f.settings}
        </Button>
      </div>
    </div>
  );
}
