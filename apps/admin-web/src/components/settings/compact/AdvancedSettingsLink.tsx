/**
 * 「高级设置（N）›」文本按钮：点开二级弹窗（useAdvancedSettings().open）。
 * - count 由调用方给（卡片已有 descriptor 时省一次订阅）；没给就自己 useConfig(ns) 按档位算（与弹窗里显示的行数同口径）；
 * - 算出来是 0（或 descriptor 还没到）不渲染；label 可换成「配置」等别的字样（计数仍决定渲不渲染）。
 */
import { RightOutlined } from '@ant-design/icons';
import { Button } from 'antd';
import { useConfig } from '../../../hooks/useConfig';
import { useMessages } from '../../../i18n/messages';
import { useAdvancedSettings, type CompactTier } from '../../../store/advancedSettings';
import { rowHiddenFieldsOf } from '../promptFields';
import { compactRowCount } from './compactModel';

export interface AdvancedSettingsLinkProps {
  namespace: string;
  /** 默认 'advanced'。 */
  tier?: CompactTier;
  count?: number;
  label?: string;
  size?: 'small' | 'middle';
  exclude?: readonly string[];
}

function LinkButton({ namespace, tier = 'advanced', count, label, size = 'small', exclude }: AdvancedSettingsLinkProps & { count: number }) {
  const t = useMessages().settings.compact;
  const open = useAdvancedSettings((state) => state.open);
  if (count === 0) return null;
  return (
    <Button
      type="link"
      size={size}
      className="cpm-cfg-advanced-link"
      data-namespace={namespace}
      data-tier={tier}
      data-count={count}
      style={{ padding: 0, height: 'auto', fontSize: size === 'small' ? 12 : 13, whiteSpace: 'nowrap' }}
      onClick={() => open(namespace, { tier, ...(exclude !== undefined ? { exclude } : {}) })}
    >
      {label ?? t.advanced(count)} <RightOutlined style={{ fontSize: 9 }} />
    </Button>
  );
}

/** 没给 count：自己订阅配置面按档位算。 */
function CountedLink(props: AdvancedSettingsLinkProps) {
  const { data } = useConfig(props.namespace);
  const tier = props.tier ?? 'advanced';
  if (data === undefined) return null;
  const count = compactRowCount(data, { tier, showLocked: tier !== 'common', ...(props.exclude !== undefined ? { exclude: props.exclude } : {}), hidden: rowHiddenFieldsOf(props.namespace) });
  return <LinkButton {...props} count={count} />;
}

export function AdvancedSettingsLink(props: AdvancedSettingsLinkProps) {
  return props.count !== undefined ? <LinkButton {...props} count={props.count} /> : <CountedLink {...props} />;
}
