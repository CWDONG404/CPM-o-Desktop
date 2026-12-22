/**
 * 引导向导 · 外壳：fixed 全屏覆盖层（不改 AppShell）= 左侧 sticky 步骤栏（220）+ 右侧内容卡（最大宽 720 居中）+ 卡下按钮行。
 * 右上角：语言切换器（首次打开就能换语言，切换即时生效）+「稍后再说」文字链（标记完成并回开始页）。
 * 根类名 cpm-onboarding-root，颜色全部走 theme/tokens。
 */
import type { ReactNode, Ref } from 'react';
import { LocaleSwitcher } from '../../i18n/LocaleSwitcher';
import { useMessages } from '../../i18n/messages';
import { BG_CONTAINER, BG_LAYOUT, BORDER_SUBTLE, FONT_DISPLAY, RADIUS_CARD, TEXT_PRIMARY, TEXT_SECONDARY } from '../../theme/tokens';
import { StepRail, type StepRailProps } from './StepRail';

const RAIL_WIDTH = 220;
const CONTENT_MAX_WIDTH = 720;

export interface OnboardingShellProps extends StepRailProps {
  /** 步骤切换时向导页把滚动容器滚回顶部。 */
  scrollRef?: Ref<HTMLDivElement>;
  onLater: () => void;
  /** 内容卡下方的按钮行（上一步 / 步数计数等）。 */
  footer?: ReactNode;
  children: ReactNode;
}

export function OnboardingShell({ steps, current, states, onSelect, scrollRef, onLater, footer, children }: OnboardingShellProps) {
  const m = useMessages();
  return (
    <div
      className="cpm-onboarding-root"
      role="dialog"
      aria-modal="true"
      aria-label={m.onboarding.shell.title}
      ref={scrollRef}
      style={{ position: 'fixed', top: 'var(--cpm-titlebar-inset, 0px)', left: 0, right: 0, bottom: 0, zIndex: 1000, background: BG_LAYOUT, overflow: 'auto', color: TEXT_PRIMARY }}
    >
      <div className="cpm-onboarding-frame" style={{ minHeight: '100%', display: 'flex' }}>
        <aside
          className="cpm-onboarding-rail"
          style={{
            width: RAIL_WIDTH,
            flex: `0 0 ${RAIL_WIDTH}px`,
            position: 'sticky',
            top: 0,
            alignSelf: 'flex-start',
            height: 'calc(100vh - var(--cpm-titlebar-inset, 0px))',
            overflow: 'auto',
            boxSizing: 'border-box',
            padding: '28px 14px',
            background: BG_CONTAINER,
            borderRight: `1px solid ${BORDER_SUBTLE}`,
          }}
        >
          <div style={{ padding: '0 10px 18px' }}>
            <div style={{ fontFamily: FONT_DISPLAY, fontSize: 18, fontWeight: 600, color: TEXT_PRIMARY }}>{m.common.appName}</div>
            <div style={{ fontSize: 12, color: TEXT_SECONDARY, marginTop: 2 }}>{m.onboarding.shell.title}</div>
          </div>
          <StepRail steps={steps} current={current} states={states} onSelect={onSelect} />
        </aside>

        <main className="cpm-onboarding-main" style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
          <header className="cpm-onboarding-header" style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 16, padding: '16px 28px 0' }}>
            <LocaleSwitcher size="small" />
            <a role="button" tabIndex={0} onClick={onLater} onKeyDown={(event) => (event.key === 'Enter' || event.key === ' ') && onLater()} style={{ color: TEXT_SECONDARY, fontSize: 13 }}>
              {m.common.later}
            </a>
          </header>
          <div style={{ flex: 1, display: 'flex', justifyContent: 'center', padding: '12px 28px 40px' }}>
            <div style={{ width: '100%', maxWidth: CONTENT_MAX_WIDTH }}>
              <section className="cpm-onboarding-card cpm-card" style={{ background: BG_CONTAINER, border: `1px solid ${BORDER_SUBTLE}`, borderRadius: RADIUS_CARD, padding: '28px 32px' }}>
                {children}
              </section>
              {footer !== undefined && (
                <div className="cpm-onboarding-footer" style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 14 }}>
                  {footer}
                </div>
              )}
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}
