/**
 * 设置 › 诊断 › 就绪体检：/health/precheck 全量项（比快速开始的清单多 sqlite / 数据目录 / 配置种子等），每项一行 SettingRow：
 *   [状态点][名称][状态短词] ……… [去处理 ›]
 * - 与开始页清单、快速开始共用 query key（['health','precheck']），30 秒一次；标题行右侧可手动刷新；
 * - 带 action 的行整行可点（SettingRow onClick → role=button + 键盘可达），直达处置深链（配置面具体字段 / 分组 / 观测页）；
 * - detail 不写在行里：悬停 / 聚焦时进右侧解释面板；
 * - off（配置关闭而非缺失）的行按「未开启」呈现，不当问题报；
 * - 文案：项目 label 按 item.key 查文案包（settings.precheck.labels），查不到用服务端 label；detail 与 action.label
 *   是服务端按语言给的原文原样展示；「正常 / 待处理 / 未配置 / 未开启」用 common.status。
 */
import { ReloadOutlined, RightOutlined } from '@ant-design/icons';
import { Button } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { fetchHealthPrecheck } from '../../api/admin';
import type { HealthPrecheckItem } from '../../types/api';
import { PRECHECK_QUERY_KEY } from '../../hooks/useSetupChecklist';
import { useMessages, type Messages } from '../../i18n/messages';
import { itemLabel, rowState, type PrecheckRowState } from '../readiness/precheckItems';
import { SettingRow } from './compact/SettingRow';

// 状态 / 标签口径搬到 readiness/precheckItems（就绪中心抽屉共用），这里原样再导出
export { itemLabel, rowState, type PrecheckRowState };

const PRECHECK_REFRESH_MS = 30_000;

/** 状态短文案（common.status；ok/warn/fail 与服务端 status 同名，off 是前端呈现态）。 */
function stateText(m: Messages, state: PrecheckRowState): string {
  return m.common.status[state];
}

export function PrecheckRow({ item, onNavigate }: { item: HealthPrecheckItem; onNavigate: (href: string) => void }) {
  const m = useMessages();
  const state = rowState(item);
  const text = stateText(m, state);
  const label = itemLabel(m, item);
  const href = item.action?.href;
  const actionLabel = item.action?.label ?? m.settings.precheck.goHandle;
  return (
    <SettingRow
      className={`cpm-settings-precheck-row cpm-settings-precheck-${state}`}
      data-key={item.key}
      dense
      status={state}
      label={label}
      helpTitle={label}
      help={item.detail}
      meta={state === 'ok' ? undefined : <span className={state === 'off' ? undefined : 'cpm-cfg-warn'}>{text}</span>}
      control={
        href !== undefined ? (
          <Button type="link" size="small" className="cpm-settings-precheck-action" style={{ padding: 0, height: 'auto', fontSize: 12 }}>
            {actionLabel} <RightOutlined style={{ fontSize: 9 }} />
          </Button>
        ) : null
      }
      {...(href !== undefined ? { onClick: () => onNavigate(href) } : {})}
    />
  );
}

export function PrecheckPanel() {
  const m = useMessages();
  const t = m.settings.precheck;
  const navigate = useNavigate();
  const precheck = useQuery({ queryKey: PRECHECK_QUERY_KEY, queryFn: fetchHealthPrecheck, refetchInterval: PRECHECK_REFRESH_MS, retry: false });
  const items = precheck.data?.items ?? [];
  return (
    <div className="cpm-settings-precheck cpm-cfg-rows" data-fetching={precheck.isFetching ? '1' : undefined}>
      <SettingRow
        className="cpm-settings-group-head"
        data-key="precheck"
        label={t.title}
        helpTitle={t.title}
        help={m.settings.special.setup.description}
        meta={<span>{t.cadence}</span>}
        control={<Button size="small" type="text" icon={<ReloadOutlined />} aria-label={t.refresh} title={t.refresh} loading={precheck.isFetching} onClick={() => void precheck.refetch()} />}
      />
      {items.length === 0 ? <div className="cpm-cfg-empty">{precheck.isLoading ? t.running : t.notAvailable}</div> : items.map((item) => <PrecheckRow key={item.key} item={item} onNavigate={(href) => void navigate(href)} />)}
    </div>
  );
}
