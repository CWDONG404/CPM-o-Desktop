/**
 * 设置页里「已移到别处」的提示条（2026-10-09 能力 / 设置去重，口径见 settings/capabilityHomes.ts；10-16 页内家，口径见 pageHomes.ts）：
 * - CapabilityNotice：一句话 + 「去能力页 ›」按钮（可带锚点直达区块 / 工具行；linkLabel 可换成「去记忆页」等）；
 * - MovedFieldNotice：深链到挪走的字段 / 配置面时用，按注册表取字段标签（随语言覆盖）——
 *   页内家 namespace（记忆 / 自动化 / 能力 / 画布页的参数）→「『L1 注入预算』现在在「记忆」页管理」+「去记忆页」（功能页设置抽屉并定位字段）；
 *   归能力页管的隐藏字段 →「『delegate_task 开关』现在在「能力」页管理」+「去能力页」（对应工具行）。
 */
import { RightOutlined } from '@ant-design/icons';
import { Alert, Button } from 'antd';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useConfig } from '../../hooks/useConfig';
import { useMessages } from '../../i18n/messages';
import { capabilityHref, capabilityHrefFor } from './capabilityHomes';
import { pageHomeHrefOf, pageHomeLabel } from './pageHomeTarget';
import { namespaceShortLabel } from './settingsSections';

export function CapabilityNotice({ text, href, linkLabel }: { text: ReactNode; href: string; linkLabel?: string }) {
  const m = useMessages();
  return (
    <Alert
      className="cpm-capability-notice"
      type="info"
      showIcon
      style={{ marginBottom: 16 }}
      message={text}
      action={
        <Link to={href} data-href={href}>
          <Button size="small">
            {linkLabel ?? m.settings.capabilityNotice.goCapabilities} <RightOutlined style={{ fontSize: 9 }} />
          </Button>
        </Link>
      }
    />
  );
}

/** 深链到挪走的字段（不给 field = 整个配置面）：页内家 → 去功能页；能力页管的隐藏字段 → 去能力页（落到对应工具行）。 */
export function MovedFieldNotice({ namespace, field }: { namespace: string; field?: string }) {
  const m = useMessages();
  const { data } = useConfig(namespace);
  const label =
    field !== undefined ? (data?.fields.find((candidate) => candidate.key === field)?.uiHint.label ?? field) : (namespaceShortLabel(m.settings, namespace) ?? data?.label ?? namespace);
  const page = pageHomeLabel(m, namespace);
  const pageHref = pageHomeHrefOf({ ns: namespace, ...(field !== undefined ? { field } : {}) });
  if (page !== undefined && pageHref !== undefined) return <CapabilityNotice text={m.settings.pageHome.moved(label, page)} href={pageHref} linkLabel={m.settings.pageHome.go(page)} />;
  return <CapabilityNotice text={m.settings.capabilityNotice.fieldMoved(label)} href={capabilityHrefFor(namespace, field) ?? capabilityHref()} />;
}
