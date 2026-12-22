/**
 * 设置 › 关于与更新（10-16 · 08-09「更新信息和开发信息分开」：提交 / 构建时间 / Node / 渠道 / 平台 → 开发者 › 构建信息（BuildInfoRows），
 * 数据目录 / 配置文件 / 日志 / 导出配置 → 数据与隐私（DataLocationRows）；这里只留用户用得到的）：
 * - 版本卡：版本号 + 产品名 + 桌面客户端 / 源码运行标签 + 帮助链接（产品首页、使用文档）；
 * - 「检查更新」→ 有新版：更新说明 +「下载更新」（进度条轮询 /app/update/status）→ 下载校验完成后
 *   「安装并重启」（canAutoInstall）或「打开安装包」+ 原因；Linux / Windows 没有自动安装（autoInstallBlockedCode=platform-unsupported）：
 *   「在资源管理器中显示安装包 / 打开安装包所在文件夹」+「打开下载页」+ 手动安装指引（install 回 action=reveal-installer，
 *   显示失败时给出安装包路径让用户自己找）；
 * - 更新卡底部（桌面客户端）「安装后的安装包」偏好：询问 / 自动删除 / 保留（/app/update/cleanup/mode；提示本身在 InstallerCleanupNotice）；
 * - 桌面客户端额外「在浏览器中打开」（同一个本机服务，屏幕共享/下载等 WKWebView 做不了的事用它）；
 * - 源码运行只显示版本与「git pull 后重新构建」，可检查最新版本但不给安装类按钮。
 * - afterVersion：调用方挂在版本卡正下方的内容（设置弹窗的「重新运行安装引导」一行；版本信息读失败时跟在报错后面）。
 * 深链：/settings?group=about 打开即检查（走服务端 10 分钟缓存）；加 &update=1 强制检查并自动开始下载
 * （新版本通知的「立即更新」与壳菜单「检查更新…」用）。
 * 文案全部走文案包 about.*（installResult.message / autoInstallBlockedReason / status.error 是桌面壳原文，原样展示；
 * 有机器码的（autoInstallBlockedCode / revealError / 桌面动作失败）按码渲染，见 desktop/platform.ts）；
 * 时间按当前语言的 Intl 标签格式化（appInfoFormat.formatTime），不写死 zh-CN。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Alert, Button, Progress, Radio, Space, Spin, Tag, message } from 'antd';
import { CloudDownloadOutlined, ExportOutlined, ReloadOutlined } from '@ant-design/icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import {
  APP_UPDATE_CLEANUP_QUERY_KEY,
  APP_UPDATE_STATUS_QUERY_KEY,
  checkAppUpdate,
  fetchAppUpdateStatus,
  fetchInstallerCleanup,
  installAppUpdate,
  openExternal,
  setInstallerCleanupMode,
  startAppUpdateDownload,
  type AppInfo,
  type AppInstallResult,
  type AppInstallerCleanupMode,
  type AppUpdateCheck,
  type AppUpdateStatus,
} from '../../api/app';
import { useAppInfo } from '../../desktop/useAppInfo';
import { openExternalUrl } from '../../desktop/bridge';
import { desktopActionReason, hostOsOf } from '../../desktop/platform';
import { useSettingsModal } from '../../store/settingsModal';
import { useLocale } from '../../i18n/locale';
import { useMessages } from '../../i18n/messages';
import { LoadError, PageLoading } from '../LoadState';
import { MarkdownText } from '../MarkdownText';
import { formatBytes } from '../../utils/formatBytes';
import { ACCENT, BG_CONTAINER, BORDER_SUBTLE, FONT_UTILITY, STATUS_OK, TEXT_PRIMARY, TEXT_SECONDARY } from '../../theme/tokens';
import { errorText, formatTime } from './appInfoFormat';
import { LegalInformation } from '../compliance/LegalInformation';

const STATUS_POLL_MS = 500;
const BUSY_STATES: ReadonlySet<string> = new Set(['downloading', 'verifying', 'installing']);
const mono = { fontFamily: FONT_UTILITY, fontSize: 12 } as const;

function Card({ title, extra, children }: { title: ReactNode; extra?: ReactNode; children: ReactNode }) {
  return (
    <div className="cpm-card" style={{ background: BG_CONTAINER, border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 14, padding: '14px 16px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10, flexWrap: 'wrap' }}>
        <div style={{ fontSize: 13, fontWeight: 600 }}>{title}</div>
        <span style={{ flex: 1 }} />
        {extra}
      </div>
      {children}
    </div>
  );
}

/** 两列键值表（与设置页提示词变量表同一视觉）。 */
function KeyValues({ rows }: { rows: Array<[string, ReactNode]> }) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '84px minmax(0, 1fr)', gap: '8px 12px', fontSize: 12.5, alignItems: 'baseline' }}>
      {rows.map(([label, value]) => (
        <div key={label} style={{ display: 'contents' }}>
          <span style={{ color: TEXT_SECONDARY }}>{label}</span>
          <span style={{ minWidth: 0, color: TEXT_PRIMARY, wordBreak: 'break-all' }}>{value}</span>
        </div>
      ))}
    </div>
  );
}

/** 实现在 utils/formatBytes（安装包善后提示也用）；这里重导出，既有 import 路径不变。 */
export { formatBytes };

/** 地址非空才算配置了（去首尾空白；空串 = 这个部署没有这个入口，界面不渲染死链）。 */
function linkUrl(value: string | undefined): string | undefined {
  const text = (value ?? '').trim();
  return text === '' ? undefined : text;
}

/**
 * 版本卡：版本号 + 产品名 + 运行形态标签 + 帮助链接（构建信息 10-16 起在「开发者 › 构建信息」）。
 * 产品首页 / 用户指南的地址来自服务端 /app/info（homepageUrl / userGuideUrl）——前端不内置任何兜底地址：
 * 两个都没配就整行不出（没有链接的「帮助」行只会是条死链）。
 */
function VersionCard({ info }: { info: AppInfo }) {
  const t = useMessages().about.version;
  const homepage = linkUrl(info.homepageUrl);
  const guide = linkUrl(info.userGuideUrl);
  const links: ReactNode[] = [
    ...(homepage !== undefined
      ? [
          <a key="home" href={homepage} target="_blank" rel="noreferrer">
            {t.productHome}
          </a>,
        ]
      : []),
    ...(guide !== undefined
      ? [
          <a key="guide" href={guide} target="_blank" rel="noreferrer">
            {t.userGuide}
          </a>,
        ]
      : []),
  ];
  return (
    <Card
      title={t.title}
      extra={
        info.desktop ? <Tag color="orange" style={{ marginInlineEnd: 0 }}>{t.desktopTag}</Tag> : <Tag style={{ marginInlineEnd: 0 }}>{t.sourceTag}</Tag>
      }
    >
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, marginBottom: 12 }}>
        <span style={{ fontSize: 22, fontWeight: 600, fontFamily: FONT_UTILITY, color: TEXT_PRIMARY }}>{info.version}</span>
        <span style={{ fontSize: 12, color: TEXT_SECONDARY }}>{info.product}</span>
      </div>
      {links.length > 0 && (
        <KeyValues
          rows={[
            [
              t.help,
              // target=_blank：桌面客户端里由桌面桥交给系统浏览器打开
              <span style={{ display: 'inline-flex', gap: 14, flexWrap: 'wrap' }}>{links}</span>,
            ],
          ]}
        />
      )}
    </Card>
  );
}

function DownloadProgress({ status }: { status: AppUpdateStatus }) {
  const t = useMessages().about.update;
  const percent = status.total > 0 ? Math.min(100, Math.floor((status.received / status.total) * 100)) : 0;
  const verifying = status.state === 'verifying';
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <Progress
        percent={verifying ? 100 : percent}
        status="active"
        strokeColor={ACCENT}
        size="small"
        showInfo={!verifying}
      />
      <span style={{ fontSize: 12, color: TEXT_SECONDARY }}>
        {verifying ? t.verifying : t.downloaded(formatBytes(status.received), status.total > 0 ? formatBytes(status.total) : '')}
      </span>
    </div>
  );
}

export interface UpdateActionsProps {
  info: AppInfo;
  check: AppUpdateCheck;
  status: AppUpdateStatus | undefined;
  onDownload: () => void;
  onInstall: (mode: 'auto' | 'open') => void;
  installResult: AppInstallResult | null;
  installBusy: boolean;
}

/** install 的结果提示：reveal-installer（Linux / Windows）按机器码渲染，其余显示桌面壳原文。导出给单测。 */
export function InstallResultAlert({ result }: { result: AppInstallResult }) {
  const m = useMessages();
  const t = m.about.update;
  // 本系统本来就不支持自动安装时，回落原因就是 platform-unsupported——上面已有手动安装指引，不重复说
  const fallback =
    result.fallbackReason !== undefined && result.fallbackCode !== 'platform-unsupported' ? t.autoInstallFallback(result.fallbackReason) : undefined;
  if (result.action === 'reveal-installer') {
    if (result.revealed === false) {
      const reason = desktopActionReason(result.revealError ?? 'app.opener_failed', m.desktop.errors);
      return <Alert type="warning" showIcon message={t.installerRevealFailed(reason, result.file ?? '')} description={fallback} />;
    }
    return <Alert type="success" showIcon message={t.installerRevealed} description={fallback} />;
  }
  return <Alert type={fallback !== undefined ? 'warning' : 'success'} showIcon message={result.message ?? ''} description={fallback} />;
}

/** 更新卡的动作区（下载 / 进度 / 安装按钮与结果）。导出给单测（静态渲染按平台断言按钮与指引）。 */
export function UpdateActions({ info, check, status, onDownload, onInstall, installResult, installBusy }: UpdateActionsProps) {
  const t = useMessages().about.update;
  const os = hostOsOf(info.platform);
  const latest = check.latest;
  // 源码运行不给安装类按钮（卡片底部有「git pull 后重新构建」的指引）
  if (latest === null || !info.desktop) return null;
  if (installResult?.restarting === true) {
    return <Alert type="info" showIcon message={t.installingRestart} description={installResult.message} />;
  }
  // Linux / Windows：没有通用的「打开安装包」，只能在文件管理器里显示它、由用户退出后手动安装
  const manualOs = os === 'mac' ? null : os;
  // 「打开下载页」= 产品首页（服务端给，没配就不出这个按钮）
  const downloadPage = linkUrl(info.homepageUrl);
  const sameVersion = status?.version === latest.version;
  const state = sameVersion ? status?.state ?? 'idle' : 'idle';
  if (state === 'downloading' || state === 'verifying') return <DownloadProgress status={status!} />;
  if (state === 'installing' || installBusy) {
    return (
      <Space>
        <Spin size="small" />
        <span style={{ fontSize: 12.5 }}>{manualOs !== null ? t.revealingInstaller : t.preparingInstall}</span>
      </Space>
    );
  }
  if (state === 'ready') {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <span style={{ fontSize: 12, color: STATUS_OK }}>
          {t.readyPrefix}
          <span style={mono}>{status?.file}</span>
        </span>
        <Space wrap>
          {info.canAutoInstall ? (
            <>
              <Button type="primary" onClick={() => onInstall('auto')}>
                {t.installAndRestart}
              </Button>
              <Button onClick={() => onInstall('open')}>{t.installManually}</Button>
            </>
          ) : manualOs !== null ? (
            <>
              <Button type="primary" onClick={() => onInstall('open')}>
                {t.revealInstaller[manualOs]}
              </Button>
              {/* target 走桌面桥：桌面客户端交系统浏览器（失败有提示），浏览器里 window.open；没配产品首页就不出这个按钮 */}
              {downloadPage !== undefined && <Button onClick={() => void openExternalUrl(downloadPage)}>{t.openDownloadPage}</Button>}
            </>
          ) : (
            <Button type="primary" onClick={() => onInstall('open')}>
              {t.openInstaller}
            </Button>
          )}
        </Space>
        {!info.canAutoInstall && manualOs !== null && (info.autoInstallBlockedCode === 'platform-unsupported' || info.autoInstallBlockedCode === undefined) ? (
          <span style={{ fontSize: 12, color: TEXT_SECONDARY }}>{t.manualInstall[manualOs]}</span>
        ) : (
          !info.canAutoInstall &&
          info.autoInstallBlockedReason !== undefined && (
            <span style={{ fontSize: 12, color: TEXT_SECONDARY }}>{t.cannotAutoInstall(info.autoInstallBlockedReason)}</span>
          )
        )}
        {installResult !== null && <InstallResultAlert result={installResult} />}
      </div>
    );
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {state === 'error' && sameVersion && <Alert type="error" showIcon message={t.downloadFailed} description={status?.error ?? t.unknownError} />}
      <Space>
        <Button type="primary" icon={<CloudDownloadOutlined />} onClick={onDownload}>
          {state === 'error' && sameVersion ? t.redownload : t.download}
        </Button>
        {latest.size !== null && <span style={{ fontSize: 12, color: TEXT_SECONDARY }}>{t.downloadTo(formatBytes(latest.size))}</span>}
      </Space>
    </div>
  );
}

/**
 * 更新卡底部的安装包善后偏好（仅桌面客户端）：询问 / 自动删除 / 保留。改了即存（POST /app/update/cleanup/mode），
 * 回包整份写回查询缓存（InstallerCleanupNotice 处理完 pending 也会让这份缓存失效重拉）。
 */
function InstallerCleanupPreference({ info, divider }: { info: AppInfo; divider: boolean }) {
  const t = useMessages().about.update.cleanup;
  const queryClient = useQueryClient();
  const cleanup = useQuery({ queryKey: APP_UPDATE_CLEANUP_QUERY_KEY, queryFn: fetchInstallerCleanup, enabled: info.desktop });
  const [saving, setSaving] = useState(false);
  const save = async (mode: AppInstallerCleanupMode): Promise<void> => {
    setSaving(true);
    try {
      const next = await setInstallerCleanupMode(mode);
      queryClient.setQueryData(APP_UPDATE_CLEANUP_QUERY_KEY, next);
    } catch (error) {
      void message.error(t.saveFailed(errorText(error)));
    } finally {
      setSaving(false);
    }
  };
  return (
    <div style={divider ? { marginTop: 12, paddingTop: 12, borderTop: `1px solid ${BORDER_SUBTLE}` } : undefined}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 12.5, color: TEXT_SECONDARY }}>{t.label}</span>
        <span style={{ flex: 1 }} />
        <Radio.Group
          optionType="button"
          size="small"
          options={[
            { label: t.ask, value: 'ask' },
            { label: t.delete, value: 'delete' },
            { label: t.keep, value: 'keep' },
          ]}
          value={cleanup.data?.mode}
          // 还没拉到偏好（或拉失败）时不给选：选了也不知道改的是哪个
          disabled={cleanup.data === undefined || saving}
          onChange={(event) => void save(event.target.value as AppInstallerCleanupMode)}
        />
      </div>
      <div style={{ fontSize: 11.5, color: TEXT_SECONDARY, marginTop: 6, lineHeight: 1.6 }}>{t.hint}</div>
    </div>
  );
}

function UpdateCard({ info }: { info: AppInfo }) {
  const t = useMessages().about.update;
  const locale = useLocale();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const [check, setCheck] = useState<AppUpdateCheck | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [installResult, setInstallResult] = useState<AppInstallResult | null>(null);
  const [installBusy, setInstallBusy] = useState(false);
  // 这个部署配没配更新源（/app/info.updateBase 空串 = 没配）：没配就不出「检查更新」，也不自动检查（否则按钮必坏）
  const hasUpdateSource = linkUrl(info.updateBase) !== undefined;
  const status = useQuery({
    queryKey: APP_UPDATE_STATUS_QUERY_KEY,
    queryFn: fetchAppUpdateStatus,
    enabled: info.desktop,
    refetchInterval: (query) => (BUSY_STATES.has(query.state.data?.state ?? '') ? STATUS_POLL_MS : false),
  });

  const runCheck = async (force: boolean): Promise<AppUpdateCheck | null> => {
    setChecking(true);
    setCheckError(null);
    try {
      const result = await checkAppUpdate(force);
      setCheck(result);
      return result;
    } catch (error) {
      setCheckError(errorText(error));
      return null;
    } finally {
      setChecking(false);
    }
  };

  const startDownload = async (): Promise<void> => {
    setInstallResult(null);
    try {
      const next = await startAppUpdateDownload();
      queryClient.setQueryData(APP_UPDATE_STATUS_QUERY_KEY, next);
      void status.refetch();
    } catch (error) {
      void message.error(t.downloadError(errorText(error)));
    }
  };

  const install = async (mode: 'auto' | 'open'): Promise<void> => {
    setInstallBusy(true);
    try {
      const result = await installAppUpdate(mode);
      setInstallResult(result);
    } catch (error) {
      void message.error(t.installError(errorText(error)));
    } finally {
      setInstallBusy(false);
      void status.refetch();
    }
  };

  // 深链 /settings?group=about&update=1 现由设置弹窗接管：参数在弹窗 store 的 extra 里（URL 形态仍兼容），用完即摘
  const modalWantsUpdate = useSettingsModal((state) => state.target?.extra?.update === '1');
  const consumeExtra = useSettingsModal((state) => state.consumeExtra);
  // 打开即检查；深链带 update=1：强制检查 + 有新版就自动开始下载，然后把参数摘掉（刷新不重复触发）
  const autoRef = useRef(false);
  useEffect(() => {
    if (autoRef.current) return;
    autoRef.current = true;
    if (!hasUpdateSource) return;
    const fromUrl = searchParams.get('update') === '1';
    const wantsUpdate = fromUrl || modalWantsUpdate;
    void (async () => {
      const result = await runCheck(wantsUpdate);
      if (!wantsUpdate) return;
      if (fromUrl) {
        const next = new URLSearchParams(searchParams);
        next.delete('update');
        setSearchParams(next, { replace: true });
      }
      if (modalWantsUpdate) consumeExtra('update');
      if (result?.hasUpdate === true && info.desktop) await startDownload();
    })();
    // 只在挂载时跑一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const latest = check?.latest ?? null;
  return (
    <Card
      title={t.title}
      extra={
        hasUpdateSource ? (
          <Button size="small" icon={<ReloadOutlined />} loading={checking} onClick={() => void runCheck(true)}>
            {t.check}
          </Button>
        ) : undefined
      }
    >
      {!hasUpdateSource && <span style={{ fontSize: 12.5, color: TEXT_SECONDARY }}>{t.noSource}</span>}
      {checkError !== null && <Alert type="error" showIcon message={t.checkFailed} description={checkError} style={{ marginBottom: 10 }} />}
      {check === null && checking && (
        <Space>
          <Spin size="small" />
          <span style={{ fontSize: 12.5, color: TEXT_SECONDARY }}>{t.checking}</span>
        </Space>
      )}
      {check !== null && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {check.error !== undefined && (
            <Alert type="warning" showIcon message={t.sourceUnreachable} description={<span>{check.error}</span>} />
          )}
          {check.error === undefined && latest === null && (
            <span style={{ fontSize: 12.5, color: TEXT_SECONDARY }}>{t.noRelease(check.current)}</span>
          )}
          {latest !== null && !check.hasUpdate && (
            <span style={{ fontSize: 12.5, color: STATUS_OK }}>
              {t.upToDate} <span style={{ color: TEXT_SECONDARY }}>{t.latestRelease(latest.version, latest.pubDate !== null ? latest.pubDate.slice(0, 10) : '')}</span>
            </span>
          )}
          {latest !== null && check.hasUpdate && (
            <>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 15, fontWeight: 600 }}>
                  {t.newVersion} <span style={{ fontFamily: FONT_UTILITY, color: ACCENT }}>{latest.version}</span>
                </span>
                <span style={{ fontSize: 12, color: TEXT_SECONDARY }}>
                  {t.current(check.current)}
                  {latest.pubDate !== null ? ` · ${t.publishedAt(formatTime(latest.pubDate, locale))}` : ''}
                  {latest.size !== null ? ` · ${formatBytes(latest.size)}` : ''}
                </span>
              </div>
              {latest.notes !== '' && (
                <div style={{ borderLeft: `3px solid ${BORDER_SUBTLE}`, paddingLeft: 10, maxHeight: 220, overflowY: 'auto' }}>
                  <MarkdownText text={latest.notes} style={{ fontSize: 12.5 }} />
                </div>
              )}
              <UpdateActions
                info={info}
                check={check}
                status={status.data}
                onDownload={() => void startDownload()}
                onInstall={(mode) => void install(mode)}
                installResult={installResult}
                installBusy={installBusy}
              />
            </>
          )}
        </div>
      )}
      {/* 安装包善后偏好随时可改，不放进 check !== null 分支（检查中 / 检查失败也看得到）；上面有内容时用细线隔开 */}
      {info.desktop && <InstallerCleanupPreference info={info} divider={check !== null || checking || checkError !== null} />}
      {check !== null && <div style={{ fontSize: 11, color: TEXT_SECONDARY, marginTop: 10 }}>{t.lastChecked(formatTime(check.checkedAt, locale))}</div>}
      {!info.desktop && <div style={{ fontSize: 11.5, color: TEXT_SECONDARY, marginTop: 10, lineHeight: 1.6 }}>{t.sourceRunHint}</div>}
    </Card>
  );
}

function BrowserCard() {
  const m = useMessages();
  const t = m.about.browser;
  const [busy, setBusy] = useState(false);
  return (
    <Card title={t.title}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 12.5, color: TEXT_SECONDARY, flex: '1 1 280px', lineHeight: 1.6 }}>{t.hint(window.location.origin)}</span>
        <Button
          icon={<ExportOutlined />}
          loading={busy}
          onClick={() => {
            setBusy(true);
            openExternal(`${window.location.origin}/`)
              .catch((error: unknown) => void message.error(t.openFailed(desktopActionReason(error, m.desktop.errors))))
              .finally(() => setBusy(false));
          }}
        >
          {t.open}
        </Button>
      </div>
    </Card>
  );
}

export interface AboutPanelProps {
  /** 紧跟版本卡之后的内容（设置 › 关于与更新：「重新运行安装引导」一行，IA 1015 · 08-09）；版本信息读失败时跟在报错之后照样给出。 */
  afterVersion?: ReactNode;
}

export function AboutPanel({ afterVersion }: AboutPanelProps = {}) {
  const m = useMessages();
  const info = useAppInfo();
  // 进关于页即刷新一次（配置文件是否存在等会变）
  const refetchedRef = useRef(false);
  useEffect(() => {
    if (refetchedRef.current) return;
    refetchedRef.current = true;
    void info.refetch();
  }, [info]);
  if (info.data === undefined) {
    if (info.isLoading) return <PageLoading />;
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <LoadError title={m.about.loadTitle} error={info.error} onRetry={() => void info.refetch()} />
        {afterVersion}
        <LegalInformation />
      </div>
    );
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <VersionCard info={info.data} />
      {afterVersion}
      <UpdateCard info={info.data} />
      {info.data.desktop && <BrowserCard />}
      <LegalInformation />
    </div>
  );
}
