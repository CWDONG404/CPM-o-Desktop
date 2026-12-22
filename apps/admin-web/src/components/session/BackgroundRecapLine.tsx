/**
 * 「让后台做完」的下次会话提醒行（开始页问候下方 / 对话页头部提示区共用；只在界面上，不口播）：
 * 一句话（做完 N 个、没做成 M 个 + 至多 3 条摘要）+「去看看」+ ×。纯展示：数据与确认在 hooks/useBackgroundRecap，
 * 口径在 store/backgroundRecap。有没做成的任务时圆点用告警色。
 */
import { Button } from 'antd';
import type { Messages } from '../../i18n/messages';
import { recapItems, type BackgroundRecap } from '../../store/backgroundRecap';
import { ACCENT_HOVER, ACCENT_SOFT_BG, BG_CONTAINER, BORDER_SUBTLE, STATUS_CRITICAL_FILL, STATUS_OK_FILL, TEXT_PRIMARY, TEXT_SECONDARY } from '../../theme/tokens';

const VARIANT_STYLE = {
  /** 开始页：问候下方居中一块浅强调底。 */
  start: { maxWidth: 640, padding: '6px 6px 6px 12px', borderRadius: 12, background: ACCENT_SOFT_BG, fontSize: 12.5, color: TEXT_PRIMARY, textAlign: 'left' },
  /** 对话页：头部提示区通栏一行（同「上一会话已结束」行）。 */
  bar: { padding: '4px 6px 4px 12px', borderRadius: 8, background: BG_CONTAINER, border: `1px solid ${BORDER_SUBTLE}`, fontSize: 12, color: TEXT_SECONDARY },
} as const;

export function BackgroundRecapLine({
  recap,
  words,
  variant,
  onView,
  onDismiss,
}: {
  recap: BackgroundRecap;
  words: Messages['start']['backgroundRecap'];
  variant: keyof typeof VARIANT_STYLE;
  /** 「去看看」：调用方先确认再跳转（只有一个任务直达任务页）。 */
  onView(): void;
  onDismiss(): void;
}) {
  const { items, more } = recapItems(recap);
  return (
    <div role="status" className="cpm-background-recap" style={{ display: 'flex', alignItems: 'center', gap: 8, ...VARIANT_STYLE[variant] }}>
      <span aria-hidden style={{ width: 6, height: 6, borderRadius: '50%', flex: 'none', background: recap.failed.length > 0 ? STATUS_CRITICAL_FILL : STATUS_OK_FILL }} />
      <span style={{ flex: 1, minWidth: 0, lineHeight: 1.55 }}>
        {words.lead(recap.done.length, recap.failed.length, recap.afterSession ?? true)}
        {words.list(items, more)}
      </span>
      <a
        role="button"
        tabIndex={0}
        onClick={onView}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') onView();
        }}
        style={{ color: ACCENT_HOVER, flex: 'none', whiteSpace: 'nowrap' }}
      >
        {words.view}
      </a>
      <Button type="text" size="small" aria-label={words.dismiss} title={words.dismiss} onClick={onDismiss} style={{ color: TEXT_SECONDARY, padding: '0 4px', height: 20, flex: 'none' }}>
        ×
      </Button>
    </div>
  );
}
