/**
 * 权限档位三选一卡片（引导向导 · 偏好步）：谨慎 / 标准 / 放手，选中即保存（usePermissionTier.setTier，热生效）。
 * 档位由配置文件提供时（fileHint 非空）整组禁用 + tooltip 指明改文件后重启。
 * 档位文案走 usePermissionTiers()（按当前语言），卡片自己的标题 / 提示走 m.onboarding.permission。
 */
import { CheckCircleFilled } from '@ant-design/icons';
import { Spin, Tooltip } from 'antd';
import { usePermissionTier } from '../../hooks/usePermissionTier';
import { useMessages } from '../../i18n/messages';
import { usePermissionTiers } from '../../store/sessionPrefs';
import { ACCENT, ACCENT_SOFT_BG, BG_CONTAINER, BORDER_SUBTLE, FONT_UTILITY, TEXT_PRIMARY, TEXT_SECONDARY } from '../../theme/tokens';

export function PermissionTierCards() {
  const m = useMessages();
  const tiers = usePermissionTiers();
  const { tier, setTier, saving, fileHint, loaded } = usePermissionTier();
  const locked = fileHint !== undefined;

  return (
    <div className="cpm-onboarding-permission" style={{ marginBottom: 24 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 13, fontWeight: 600, color: TEXT_PRIMARY }}>{m.onboarding.permission.title}</span>
        <span style={{ fontSize: 12, color: TEXT_SECONDARY }}>{m.onboarding.permission.hint}</span>
        {saving && <Spin size="small" />}
      </div>
      <div role="radiogroup" aria-label={m.onboarding.permission.title} style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 10 }}>
        {tiers.map((item) => {
          const selected = loaded && item.value === tier;
          const card = (
            <button
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={locked || saving}
              onClick={() => setTier(item.value)}
              data-tier={item.value}
              style={{
                width: '100%',
                textAlign: 'left',
                padding: '12px 14px',
                borderRadius: 10,
                border: `1px solid ${selected ? ACCENT : BORDER_SUBTLE}`,
                background: selected ? ACCENT_SOFT_BG : BG_CONTAINER,
                color: TEXT_PRIMARY,
                cursor: locked || saving ? 'not-allowed' : 'pointer',
                opacity: locked ? 0.6 : 1,
                font: 'inherit',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span style={{ fontSize: 14, fontWeight: 600 }}>{item.label}</span>
                {selected && <CheckCircleFilled style={{ color: ACCENT }} />}
              </div>
              <div style={{ fontSize: 12, color: TEXT_SECONDARY, marginTop: 2 }}>{item.brief}</div>
              <div style={{ fontSize: 12, color: TEXT_SECONDARY, lineHeight: 1.5, marginTop: 6 }}>{item.detail}</div>
              {/* 内部策略标签（confirm=all / risky / none），不翻译 */}
              <div style={{ fontFamily: FONT_UTILITY, fontSize: 11, color: TEXT_SECONDARY, marginTop: 6 }}>{item.tag}</div>
            </button>
          );
          // 禁用按钮不冒泡鼠标事件：Tooltip 挂在包裹层上
          return locked ? (
            <Tooltip key={item.value} title={fileHint}>
              <span style={{ display: 'block' }}>{card}</span>
            </Tooltip>
          ) : (
            <span key={item.value} style={{ display: 'block' }}>
              {card}
            </span>
          );
        })}
      </div>
    </div>
  );
}
