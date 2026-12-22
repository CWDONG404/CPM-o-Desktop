/**
 * 设置 › 数据与隐私 的「数据位置」「导出配置」两块（10-16 · 08-05「本页只留录音、存档、推送、数据路径与导出」，路径与导出从关于页搬来）：
 * - DataLocationRows：数据目录 / 配置文件（已存在 / 尚未创建）/ 日志 / 家目录（仅桌面客户端）各一行 SettingRow——名称在左，
 *   路径（等宽、过长省略，全文进右侧解释面板）+ 动作在右：桌面客户端「在文件管理器中显示」（POST /app/reveal，仅桌面模式可用；
 *   按系统措辞——macOS「在访达中显示」/ Windows「在资源管理器中显示」/ Linux「在文件管理器中打开」（xdg-open 只能开所在文件夹），
 *   失败按机器码 AppDesktopErrorCode 渲染 messages.desktop），浏览器 / 源码运行「复制路径」；
 * - ConfigExportRow：「当前配置（已脱敏）」一行 + 「下载」（GET /api/v1/config/export 附件；只含改过的项、密钥抹掉，说明进解释面板）。
 * 数据来自 useAppInfo（与桌面桥共用一次请求）；读失败给 LoadError + 重试。行模型 dataLocationsOf 是纯函数（单测）。
 */
import { useState, type ReactNode } from 'react';
import { CopyOutlined, DownloadOutlined, FolderOpenOutlined } from '@ant-design/icons';
import { Button, Spin, Tag, message } from 'antd';
import { CONFIG_EXPORT_URL, revealAppPath, type AppInfo, type AppRevealTarget } from '../../api/app';
import { desktopActionReason, hostOsOf, type HostOs } from '../../desktop/platform';
import { useAppInfo } from '../../desktop/useAppInfo';
import { useMessages, type Messages } from '../../i18n/messages';
import { LoadError } from '../LoadState';
import { SettingRow } from './compact';

/** 导出配置下载时的文件名。 */
export const CONFIG_EXPORT_FILENAME = 'cpmo-desktop.config.json';

export interface DataLocation {
  key: AppRevealTarget;
  label: string;
  path: string;
  /** 配置文件：是否已创建。 */
  exists?: boolean;
  /** 解释面板正文（路径全文 + 补充说明）。 */
  help: string;
}

/** 应用信息 → 数据位置各行（日志没有时不出；家目录只在桌面客户端出）。 */
export function dataLocationsOf(info: AppInfo, t: Messages['about']['locations']): DataLocation[] {
  const rows: DataLocation[] = [
    { key: 'data', label: t.dataDir, path: info.dataDir, help: info.dataDir },
    { key: 'config', label: t.configFile, path: info.configFile, exists: info.configFileExists, help: `${info.configFile}\n\n${t.configHint}` },
  ];
  if (info.logFile !== null) rows.push({ key: 'logs', label: t.logFile, path: info.logFile, help: info.logFile });
  if (info.desktop) rows.push({ key: 'home', label: t.home, path: info.home, help: info.home });
  return rows;
}

function copyPath(path: string, t: Messages['about']['locations'], copied: string): void {
  // 非安全上下文里 navigator.clipboard 不存在：放进 then 里让同步抛错也走 catch
  void Promise.resolve()
    .then(() => navigator.clipboard.writeText(path))
    .then(() => message.success(copied))
    .catch(() => message.warning(t.copyFailed));
}

/** 行尾动作：os = 桌面客户端所在系统（给「在文件管理器中显示」，按系统措辞）；null = 浏览器 / 源码运行（给「复制路径」）。 */
function LocationAction({ row, os }: { row: DataLocation; os: HostOs | null }) {
  const m = useMessages();
  const t = m.about.locations;
  const words = m.desktop;
  const [busy, setBusy] = useState(false);
  if (os === null) {
    return (
      <Button size="small" type="text" icon={<CopyOutlined />} aria-label={t.copyPath} title={t.copyPath} onClick={() => copyPath(row.path, t, m.common.copied)} />
    );
  }
  return (
    <Button
      size="small"
      icon={<FolderOpenOutlined />}
      loading={busy}
      onClick={() => {
        setBusy(true);
        revealAppPath(row.key)
          .catch((error: unknown) => void message.error(words.revealFailed(desktopActionReason(error, words.errors))))
          .finally(() => setBusy(false));
      }}
    >
      {words.reveal[os]}
    </Button>
  );
}

/** 应用信息还没到 / 读失败时的占位（导出一行不依赖应用信息，不走这里）。 */
function InfoState({ info, children }: { info: ReturnType<typeof useAppInfo>; children: (data: AppInfo) => ReactNode }) {
  const m = useMessages();
  if (info.data !== undefined) return <>{children(info.data)}</>;
  if (info.isLoading) return <Spin size="small" style={{ display: 'block', margin: '12px auto' }} />;
  return <LoadError title={m.about.loadTitle} error={info.error} onRetry={() => void info.refetch()} />;
}

export function DataLocationRows() {
  const m = useMessages();
  const t = m.about.locations;
  const info = useAppInfo();
  return (
    <InfoState info={info}>
      {(data) => (
        <div className="cpm-cfg-rows cpm-settings-locations">
          {dataLocationsOf(data, t).map((row) => (
            <SettingRow
              key={row.key}
              data-key={`location:${row.key}`}
              label={row.label}
              help={row.help}
              meta={row.exists === undefined ? undefined : row.exists ? <Tag color="green" style={{ margin: 0 }}>{t.exists}</Tag> : <Tag style={{ margin: 0 }}>{t.notCreated}</Tag>}
              control={
                <>
                  <span className="cpm-cfg-readonly" title={row.path}>
                    {row.path}
                  </span>
                  <LocationAction row={row} os={data.desktop ? hostOsOf(data.platform) : null} />
                </>
              }
            />
          ))}
        </div>
      )}
    </InfoState>
  );
}

export function ConfigExportRow() {
  const t = useMessages().about.locations;
  return (
    <div className="cpm-cfg-rows cpm-settings-export">
      <SettingRow
        data-key="config-export"
        label={t.exportConfig}
        help={t.exportHint}
        control={
          <Button size="small" icon={<DownloadOutlined />} href={CONFIG_EXPORT_URL} download={CONFIG_EXPORT_FILENAME}>
            {t.exportDownload}
          </Button>
        }
      />
    </div>
  );
}
