/**
 * 设置 › 权限与安全 › 权限档位：一行 Segmented 三选一（谨慎 / 标准 · 默认 / 放手；配置中心 namespace permission，key tier；保存即热生效），
 * 档位含义（每档一句 + confirm 标签 + 先问 / 直接做清单）进右侧解释面板；档位由配置文件提供时禁用并在名称旁给锁。
 * 命令允许清单不再是一行跳转（10-16 · 08-04）：命令执行（executor）整组就在同一分组下方，直接编辑。
 * 档位名 / 说明按当前语言取（usePermissionTiers），其余文案在 settings.permission。
 */
import { useRef } from 'react';
import { LockOutlined } from '@ant-design/icons';
import { Segmented, Tooltip } from 'antd';
import { usePermissionTiers, type PermissionTier, type PermissionTierOption } from '../../store/sessionPrefs';
import { usePermissionTier } from '../../hooks/usePermissionTier';
import { useMessages, type Messages } from '../../i18n/messages';
import { SettingRow } from './compact/SettingRow';
import { useFocusFlash } from './compact/useFocusFlash';

/** 档位行的 data-key（= permission.tier）。 */
export const PERMISSION_TIER_KEY = 'tier';

/** 档位行的解释正文：一句总说明 + 每档「名称（confirm 标签）：说明」。 */
export function permissionTierHelp(tiers: readonly Pick<PermissionTierOption, 'label' | 'tag' | 'detail'>[], text: Messages['settings']['permission']): string {
  return [text.subtitle, ...tiers.map((tier) => `${tier.label}（${tier.tag}）：${tier.detail}`)].join('\n');
}

export interface PermissionPanelProps {
  /** 深链 ?field=tier：高亮档位行。 */
  focusField?: string;
}

export function PermissionPanel({ focusField }: PermissionPanelProps = {}) {
  const m = useMessages();
  const t = m.settings.permission;
  const tiers = usePermissionTiers();
  const { tier: permission, setTier, saving, fileHint } = usePermissionTier();
  const rootRef = useRef<HTMLDivElement>(null);
  const flashKey = useFocusFlash(rootRef, focusField, true);
  const options = tiers.map((tier) => ({ value: tier.value, label: tier.value === 'standard' ? `${tier.label} · ${m.common.default}` : tier.label }));
  return (
    <div ref={rootRef} className="cpm-cfg-rows cpm-settings-permission">
      <SettingRow
        className={`cpm-cfg-row${flashKey === PERMISSION_TIER_KEY ? ' cpm-cfg-row-focus' : ''}`}
        data-key={PERMISSION_TIER_KEY}
        label={t.title}
        helpTitle={t.title}
        help={permissionTierHelp(tiers, t)}
        helpMeta={[
          { label: t.askFirst, value: t.askFirstItems },
          { label: t.justDo, value: t.justDoItems },
        ]}
        meta={
          <>
            {saving && <span>{m.common.saving}</span>}
            {fileHint !== undefined && (
              <Tooltip title={fileHint}>
                <LockOutlined className="cpm-cfg-lock" aria-label={fileHint} />
              </Tooltip>
            )}
          </>
        }
        control={<Segmented size="small" className="cpm-permission-tier" value={permission} disabled={fileHint !== undefined || saving} options={options} onChange={(value) => setTier(value as PermissionTier)} />}
      />
    </div>
  );
}
