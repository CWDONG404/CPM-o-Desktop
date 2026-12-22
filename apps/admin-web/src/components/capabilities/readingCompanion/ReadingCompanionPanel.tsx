/**
 * 浏览器伴读面板（设计说明 docs/reading-companion.md §6）：两处共用同一块——
 * - 设置 › 浏览器伴读（主入口，ReadingCompanionPane 把它放在 reading-companion 组标题行下面，端口 / 令牌在标题行的「高级设置」里）；
 * - 能力页「前台工具」tab 顶部的伴读卡片（variant='card'：多一个标题 + 一句介绍 +「在设置中打开」）。
 * 2026-12-04 用户反馈「没看到伴读插件在哪设置」：此前面板挂在前台工具 page_read 那一行下面，且要分别打开插件总开关与 page_read 行两个开关。
 *
 * 行形态沿用设置行（SettingRow：名称在前、控件在后，长说明悬停进右侧解释面板）：
 *   启用浏览器伴读 ……………………………………………… [开关]   ← 一个开关写两个键（readingCompanionModel.companionWrites）
 *   ⚠ 两项只开了一项 ………………………………………… [一起打开]
 *   ● 等待扩展连入 · 127.0.0.1:18931 ……………… [导出扩展]   ← 开着才出
 *     导出后的路径（可复制）/ 装扩展三步（开着、还没连上过时）
 *   后台还能做（可选）：读长文 / 翻译网页 / 替我在网页上操作（brain-tools 三个开关；开着或其中有开着的才出）
 * 设置分组页脚另有一行「逐个工具的开关在「能力」页 ›」（ReadingCompanionToolsLink，作为分组 tail）。
 * 配置文件锁住的键：开关置灰 + 提示（与 NativeToolSwitch 同口径），补全只写没锁的。所有文案来自 messages.readingCompanion。
 *
 * 容器（ReadingCompanionPanel）取数与写入，展示（ReadingCompanionPanelView）只管渲染——单测直接喂各种状态。
 */
import { ExclamationCircleFilled, RightOutlined } from '@ant-design/icons';
import { useQueryClient } from '@tanstack/react-query';
import { Button, Switch, Tooltip, Typography, message } from 'antd';
import { useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { ReadingCompanionExportResult } from '@cpmo/protocol';
import { READING_COMPANION_EXPORT_DIR, readingCompanionErrorKeyOf } from '../../../api/readingCompanion';
import { useConfig, useConfigMutation } from '../../../hooks/useConfig';
import { useReadingCompanionExport, useReadingCompanionStatus } from '../../../hooks/useReadingCompanion';
import { useMessages, type Messages } from '../../../i18n/messages';
import type { ConfigNamespaceDescriptor } from '../../../types/api';
import { fileLockHint } from '../../ConfigForm';
import { READING_COMPANION_ANCHOR, READING_COMPANION_NAMESPACE, readingCompanionCapabilityHref } from '../../settings/capabilityHomes';
import { COMPACT_THEME_STYLE } from '../../settings/compact/CompactNamespaceRows';
import { SettingRow } from '../../settings/compact/SettingRow';
import { useFocusFlash } from '../../settings/compact/useFocusFlash';
import { FeatureSettingsLink } from '../../settings/feature/FeatureSettingsLink';
import { settingsSectionHref } from '../../settings/settingsSections';
import { NativeToolSwitch } from '../../tools/NativeToolSwitch';
import { errorText } from '../useCapabilityData';
import {
  COMPANION_MASTER_KEY,
  COMPANION_TOOLS_KEY,
  companionSwitchState,
  companionWrites,
  isPending,
  readingCompanionView,
  rowStatusOf,
  showInstallGuide,
  toneOf,
  type CompanionSwitchInput,
  type CompanionSwitchState,
  type CompanionWrite,
  type ReadingCompanionView,
} from './readingCompanionModel';
import './readingCompanion.css';

/** 设置里的伴读分组（能力页卡片右上角「在设置中打开」）。 */
export const READING_COMPANION_SETTINGS_HREF = settingsSectionHref('browser');
/** Chrome 扩展管理页（网页里不能直接跳 chrome://，给一个可复制的地址）。 */
const CHROME_EXTENSIONS_URL = 'chrome://extensions';
/** 后台三项伴读能力的开关（brain-tools；与能力页「后台工具」浏览器伴读组是同一组键）。 */
const BACKGROUND_NAMESPACE = 'brain-tools';
export const BACKGROUND_KEYS = { read: 'pageReadEnabled', translate: 'pageTranslateEnabled', act: 'pageActEnabled' } as const;
type BackgroundItem = keyof typeof BACKGROUND_KEYS;
const BACKGROUND_ITEMS: readonly BackgroundItem[] = ['read', 'translate', 'act'];

/** 行的 data-key（深链 ?ns=reading-companion&field=enabled 高亮「启用」那一行）。 */
export const READING_COMPANION_ROW_KEYS = { enable: COMPANION_MASTER_KEY.key, status: 'status' } as const;

export type ReadingCompanionVariant = 'settings' | 'card';

type Text = Messages['readingCompanion'];

/** 状态行：主文案 + 补充（每段前由样式加中点）+ 可选的「换端口」。 */
function statusParts(view: ReadingCompanionView, t: Text): { main: string; details: string[]; changePort: boolean } {
  switch (view.kind) {
    case 'loading':
      return { main: t.status.loading, details: [], changePort: false };
    case 'unavailable':
      return { main: t.status.unavailable, details: [], changePort: false };
    case 'loadFailed':
      return { main: t.status.loadFailed(view.reason), details: [], changePort: false };
    case 'off':
      return { main: t.status.off, details: [t.status.offDetail], changePort: false };
    case 'starting':
      return { main: t.status.starting, details: [], changePort: false };
    case 'waiting':
      return { main: t.status.waiting, details: [t.status.waitingDetail(view.port)], changePort: false };
    case 'connected':
      return {
        main: t.status.connected,
        details: [view.browser, view.extensionVersion !== undefined ? t.status.version(view.extensionVersion) : undefined].filter((part): part is string => part !== undefined),
        changePort: false,
      };
    case 'reconnecting':
      return { main: t.status.reconnecting, details: [t.status.reconnectingDetail], changePort: false };
    case 'portInUse':
      return { main: t.status.portInUse(view.port), details: [t.status.portInUseDetail], changePort: true };
    case 'listenFailed':
      return { main: t.status.listenFailed(view.port), details: [], changePort: true };
  }
}

export interface ReadingCompanionPanelViewProps {
  variant: ReadingCompanionVariant;
  view: ReadingCompanionView;
  /** 「启用浏览器伴读」开关的状态（companionSwitchState）。 */
  switchState: CompanionSwitchState;
  /** 正在写配置（开关转圈、补全按钮转圈）。 */
  saving: boolean;
  onToggle: (on: boolean) => void;
  onFix: () => void;
  /** 后台三项的开关控件（容器里是 NativeToolSwitch；单测可传占位）；不给 = 不出后台块。 */
  background?: Readonly<Record<BackgroundItem, ReactNode>>;
  lastExport?: ReadingCompanionExportResult;
  exporting: boolean;
  onExport: () => void;
  /** 深链高亮的行（data-key）。 */
  flashKey?: string | null;
}

export function ReadingCompanionPanelView({ variant, view, switchState, saving, onToggle, onFix, background, lastExport, exporting, onExport, flashKey }: ReadingCompanionPanelViewProps) {
  const m = useMessages();
  const t = m.readingCompanion;
  const tone = toneOf(view.kind);
  const { main, details, changePort } = statusParts(view, t);
  const enabled = switchState.checked;
  const exportable = enabled && view.kind !== 'unavailable';
  const guide = enabled && showInstallGuide(view.kind);
  const partial = switchState.kind === 'toolsOff' || switchState.kind === 'masterOff';
  // 装扩展三步出着、还没导出过：「导出扩展」就是下一步，按钮升一档
  const nextStepExport = guide && lastExport === undefined;
  const rowClass = (key: string): string | undefined => (flashKey === key ? 'cpm-cfg-row-focus' : undefined);
  const enableClass = rowClass(READING_COMPANION_ROW_KEYS.enable);
  const statusClass = [isPending(view.kind) ? 'cap-rc-row-pending' : '', rowClass(READING_COMPANION_ROW_KEYS.status) ?? ''].filter((part) => part !== '').join(' ');

  const switchControl = (
    <Tooltip title={switchState.lock}>
      <Switch
        size="small"
        checked={switchState.checked}
        disabled={switchState.disabled}
        loading={saving}
        aria-label={t.enable.label}
        data-rc-enable=""
        onChange={onToggle}
      />
    </Tooltip>
  );

  return (
    <div className={`cap-rc cap-rc-v-${variant}`} style={COMPACT_THEME_STYLE} data-reading-companion={view.kind} data-rc-switch={switchState.kind}>
      {variant === 'card' && (
        <header className="cap-rc-head">
          <div className="cap-rc-head-text">
            <h3 className="cap-rc-title">{t.title}</h3>
            <p className="cap-rc-intro">{t.intro}</p>
          </div>
          <Link to={READING_COMPANION_SETTINGS_HREF} className="cap-rc-head-link" data-rc-open-settings="">
            {t.openSettings} <RightOutlined style={{ fontSize: 9 }} />
          </Link>
        </header>
      )}
      <div className="cpm-cfg-rows">
        <SettingRow data-key={READING_COMPANION_ROW_KEYS.enable} {...(enableClass !== undefined ? { className: enableClass } : {})} label={t.enable.label} help={t.enable.help} control={switchControl} />
        {partial && (
          <div className="cap-rc-note" role="status" data-rc-partial={switchState.kind}>
            <ExclamationCircleFilled className="cap-rc-note-icon" aria-hidden />
            <span className="cap-rc-note-text">{switchState.kind === 'toolsOff' ? t.partial.toolsOff : t.partial.masterOff}</span>
            {switchState.fix.length > 0 ? (
              <Button size="small" loading={saving} onClick={onFix} data-rc-fix="">
                {t.partial.fix}
              </Button>
            ) : (
              switchState.fixLock !== undefined && <span className="cap-rc-note-lock">{switchState.fixLock}</span>
            )}
          </div>
        )}
        {enabled && (
          <SettingRow
            data-key={READING_COMPANION_ROW_KEYS.status}
            {...(statusClass !== '' ? { className: statusClass } : {})}
            status={rowStatusOf(tone)}
            label={
              <span role="status" data-rc-status={view.kind} data-tone={tone}>
                {main}
              </span>
            }
            helpTitle={t.status.title}
            help={t.status.help}
            meta={
              details.length > 0 || changePort ? (
                <>
                  {details.map((detail) => (
                    <span key={detail} className="cap-rc-detail">
                      {detail}
                    </span>
                  ))}
                  {changePort && (
                    <FeatureSettingsLink namespace={READING_COMPANION_NAMESPACE} field="port" data-rc-change-port="">
                      {t.status.changePort}
                    </FeatureSettingsLink>
                  )}
                </>
              ) : undefined
            }
            control={
              <Tooltip title={exportable ? undefined : t.export.disabledHint}>
                <Button size="small" type={nextStepExport ? 'primary' : 'default'} disabled={!exportable} loading={exporting} onClick={onExport} data-rc-export="">
                  {lastExport !== undefined ? t.export.again : t.export.button}
                </Button>
              </Tooltip>
            }
          />
        )}
        {enabled && (lastExport !== undefined || guide) && (
          <div className="cap-rc-body">
            {lastExport !== undefined && (
              <div className="cap-rc-export" data-rc-exported="">
                <Typography.Text className="cap-rc-path" copyable={{ text: lastExport.path, tooltips: [t.export.copyPath, t.export.copied] }}>
                  {lastExport.path}
                </Typography.Text>
                {!guide && <span>{t.export.reloadHint}</span>}
              </div>
            )}
            {guide && (
              <div className="cap-rc-guide" data-rc-guide="">
                <span className="cap-rc-guide-title">{t.guide.title}</span>
                <ol className="cap-rc-steps">
                  <li>{t.guide.step1(READING_COMPANION_EXPORT_DIR)}</li>
                  <li>
                    {t.guide.step2Before}
                    <Typography.Text code copyable={{ text: CHROME_EXTENSIONS_URL, tooltips: [t.guide.copyUrl, t.export.copied] }}>
                      {CHROME_EXTENSIONS_URL}
                    </Typography.Text>
                    {t.guide.step2After}
                  </li>
                  <li>{t.guide.step3(READING_COMPANION_EXPORT_DIR)}</li>
                </ol>
                <span className="cap-rc-guide-foot">{t.guide.reload}</span>
              </div>
            )}
          </div>
        )}
      </div>
      {background !== undefined && (
        <section className="cap-rc-sub" data-rc-background="">
          <div className="cap-rc-sub-title">{t.background.title}</div>
          <div className="cpm-cfg-rows">
            {BACKGROUND_ITEMS.map((item) => {
              const text = t.background[item];
              const meta = 'meta' in text ? text.meta : undefined;
              return (
                <SettingRow
                  key={item}
                  data-key={`background:${item}`}
                  label={text.label}
                  {...(meta !== undefined ? { meta } : {})}
                  help={text.help}
                  control={background[item]}
                />
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}

/** 设置分组页脚的指路：逐个工具的开关在能力页（落能力页「前台工具」的伴读卡片）。 */
export function ReadingCompanionToolsLink() {
  const t = useMessages().readingCompanion;
  return (
    <p className="cap-rc-foot">
      <Link to={readingCompanionCapabilityHref()} data-rc-pointer="capabilities">
        {t.pointer.tools} <RightOutlined style={{ fontSize: 9 }} />
      </Link>
    </p>
  );
}

function booleanField(descriptor: Pick<ConfigNamespaceDescriptor, 'fields'> | undefined, key: string): boolean | undefined {
  const value = descriptor?.fields.find((field) => field.key === key)?.value;
  return typeof value === 'boolean' ? value : undefined;
}

/** 开关输入：两个配置面的当前值与配置文件锁定提示。 */
export function companionSwitchInputOf(master: ConfigNamespaceDescriptor | undefined, tools: ConfigNamespaceDescriptor | undefined): CompanionSwitchInput {
  const masterLock = fileLockHint(master, [COMPANION_MASTER_KEY.key]);
  const toolsLock = fileLockHint(tools, [COMPANION_TOOLS_KEY.key]);
  return {
    master: booleanField(master, COMPANION_MASTER_KEY.key),
    tools: booleanField(tools, COMPANION_TOOLS_KEY.key),
    ...(masterLock !== undefined ? { masterLock } : {}),
    ...(toolsLock !== undefined ? { toolsLock } : {}),
  };
}

export interface ReadingCompanionPanelProps {
  variant?: ReadingCompanionVariant;
  /** 深链 ?ns=reading-companion&field=enabled：高亮「启用浏览器伴读」那一行。 */
  focusField?: string;
}

/** 容器：两个开关读配置中心、按顺序写；连接状态开着时轮询；导出走 mutation；后台三项是 brain-tools 的原生开关。 */
export function ReadingCompanionPanel({ variant = 'settings', focusField }: ReadingCompanionPanelProps) {
  const m = useMessages();
  const t = m.readingCompanion;
  const queryClient = useQueryClient();
  const master = useConfig(COMPANION_MASTER_KEY.namespace);
  const tools = useConfig(COMPANION_TOOLS_KEY.namespace);
  const backgroundConfig = useConfig(BACKGROUND_NAMESPACE);
  const masterMutation = useConfigMutation(COMPANION_MASTER_KEY.namespace);
  const toolsMutation = useConfigMutation(COMPANION_TOOLS_KEY.namespace);
  const [saving, setSaving] = useState(false);
  const input = companionSwitchInputOf(master.data, tools.data);
  const switchState = companionSwitchState(input);
  const status = useReadingCompanionStatus(input.master);
  const exporter = useReadingCompanionExport();
  const view = readingCompanionView({ status: status.data, error: status.error });
  const rootRef = useRef<HTMLDivElement>(null);
  const flashKey = useFocusFlash(rootRef, focusField, master.data !== undefined);

  const write = async (writes: readonly CompanionWrite[], done: string): Promise<void> => {
    if (writes.length === 0 || saving) return;
    setSaving(true);
    try {
      for (const item of writes) {
        const mutation = item.namespace === COMPANION_MASTER_KEY.namespace ? masterMutation : toolsMutation;
        await mutation.mutateAsync({ [item.key]: item.value });
      }
      void message.success(done);
    } catch (error) {
      void message.error(t.enable.saveFailed(errorText(error)));
    } finally {
      setSaving(false);
      // 前台工具目录（能力页 page_read 行）跟着刷新
      void queryClient.invalidateQueries({ queryKey: ['tools'] });
    }
  };
  const onExport = (): void => {
    exporter.exportExtension().then(
      () => void message.success(t.export.done),
      (error: unknown) => {
        const key = readingCompanionErrorKeyOf(error);
        void message.error(key !== undefined ? t.errors[key] : t.export.failed(errorText(error)));
      },
    );
  };
  // 后台块：伴读开着、或后台三项里已有开着的（关掉总开关后仍能看到、能关）；brain-tools 面不在时不出
  const backgroundOn = BACKGROUND_ITEMS.some((item) => booleanField(backgroundConfig.data, BACKGROUND_KEYS[item]) === true);
  const showBackground = backgroundConfig.data !== undefined && (switchState.checked || backgroundOn);
  const background = showBackground
    ? (Object.fromEntries(
        BACKGROUND_ITEMS.map((item) => [item, <NativeToolSwitch key={item} namespace={BACKGROUND_NAMESPACE} fieldKey={BACKGROUND_KEYS[item]} label={t.background[item].label} hint={t.background[item].help} />]),
      ) as Record<BackgroundItem, ReactNode>)
    : undefined;

  return (
    <div ref={rootRef}>
      <ReadingCompanionPanelView
        variant={variant}
        view={view}
        switchState={switchState}
        saving={saving}
        onToggle={(on) => void write(companionWrites(input, on), on ? t.enable.on : t.enable.off)}
        onFix={() => void write(switchState.fix, t.enable.fixed)}
        {...(background !== undefined ? { background } : {})}
        {...(exporter.lastExport !== undefined ? { lastExport: exporter.lastExport } : {})}
        exporting={exporter.isPending}
        onExport={onExport}
        flashKey={flashKey}
      />
    </div>
  );
}

/** 能力页「前台工具」tab 顶部的伴读卡片：插件没装上（配置面读不到）时不出。 */
export function ReadingCompanionCard() {
  const master = useConfig(COMPANION_MASTER_KEY.namespace);
  if (master.data === undefined) return null;
  return (
    <section className="cap-rc-card" id={READING_COMPANION_ANCHOR}>
      <ReadingCompanionPanel variant="card" />
    </section>
  );
}
