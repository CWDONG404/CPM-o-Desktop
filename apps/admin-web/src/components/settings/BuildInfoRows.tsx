/**
 * 设置 › 开发者 › 构建信息（10-16 · 08-09「提交 / 构建 / Node / 路径迁到开发者」，从关于页的版本卡搬来；路径去了数据与隐私）：
 * 提交 / 构建时间 / Node / 渠道 / 平台各一行 SettingRow——名称在左、值在右（等宽、过长省略），悬停时值的全文进右侧解释面板。
 * 行模型 buildInfoRowsOf 是纯函数（单测）；数据来自 useAppInfo，读失败给 LoadError + 重试。
 */
import { Spin } from 'antd';
import type { AppInfo } from '../../api/app';
import { useAppInfo } from '../../desktop/useAppInfo';
import { useLocale, type Locale } from '../../i18n/locale';
import { useMessages, type Messages } from '../../i18n/messages';
import { LoadError } from '../LoadState';
import { formatTime, orDash } from './appInfoFormat';
import { SettingRow } from './compact';

export interface BuildInfoRow {
  key: 'commit' | 'builtAt' | 'node' | 'channel' | 'platform';
  label: string;
  value: string;
}

/** 应用信息 → 构建信息各行（标签复用关于页版本卡的文案 about.version.*）。 */
export function buildInfoRowsOf(info: AppInfo, t: Messages['about']['version'], locale: Locale): BuildInfoRow[] {
  return [
    { key: 'commit', label: t.commit, value: orDash(info.commit) },
    { key: 'builtAt', label: t.builtAt, value: formatTime(info.builtAt, locale) },
    { key: 'node', label: t.node, value: orDash(info.node) },
    { key: 'channel', label: t.channel, value: orDash(info.channel) },
    { key: 'platform', label: t.platform, value: `${info.platform}-${info.arch}` },
  ];
}

export function BuildInfoRows() {
  const m = useMessages();
  const locale = useLocale();
  const info = useAppInfo();
  if (info.data === undefined) {
    if (info.isLoading) return <Spin size="small" style={{ display: 'block', margin: '12px auto' }} />;
    return <LoadError title={m.about.loadTitle} error={info.error} onRetry={() => void info.refetch()} />;
  }
  return (
    <div className="cpm-cfg-rows cpm-settings-build">
      {buildInfoRowsOf(info.data, m.about.version, locale).map((row) => (
        <SettingRow
          key={row.key}
          data-key={`build:${row.key}`}
          dense
          label={row.label}
          help={row.value}
          control={
            <span className="cpm-cfg-readonly" title={row.value}>
              {row.value}
            </span>
          }
        />
      ))}
    </div>
  );
}
