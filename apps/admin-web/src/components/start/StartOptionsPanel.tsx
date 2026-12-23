/**
 * 开始页「会话选项」面板（pages/StartPage.tsx 摘要行末尾「会话选项」点开才渲染；展开态记在 store/startOptions）：
 * - 第一行：通道胶囊（文本 / 视频 / 工具调用 → session.start 的 text / mode / fc）；语音是固定通道，不再画一个点不动的「语音（必选）」胶囊
 *   （摘要行里照样写着「语音」）；前台是 GPT-Live 时视频胶囊置灰（显示为未勾、不可点，悬停「GPT-Live 不支持视频」；偏好本身不改），
 *   工具调用胶囊悬停说明「后台委派照常」；
 * - 中间：对齐的「标签 | 控件」两列网格——记忆空间、权限（标「全局」：写的是全局配置 permission.tier，悬停说明等于改 设置 › 权限）、
 *   语种（StartLanguageSelect：跟随界面语言 / 中文 / English / 自定义语种，存 sessionPrefs.promptLanguage），
 *   音色（StartVoiceSelect，同样标「全局」：写的是 o5-adapter.voice，等于改 设置 › 音色；协议不是 semantic-v5 时禁用 + 悬停原因），
 *   勾了视频才多出一行「视频来源」（放最后，开关视频时上面几行不挪位）；
 * - 最后一行：两个复选项（进入后先静音 / 完整文字供后台任务使用）；
 * - 末尾一行小号灰字：本次会话请求 mode=… · fc=…（调试向，默认视图里没有它；mode / fc 的释义悬停看）。
 * 值全部来自 store/sessionPrefs 与 usePermissionTier（调用方传进来，摘要行与面板同源）。
 * 通道胶囊类名 cpm-channel-toggle / cpm-channel-check / cpm-channel-hint 是玻璃档样式与透镜的挂点（theme/glass-a2.css、glassInteractions.ts），别改名。
 */
import { useState, type CSSProperties, type ReactNode } from 'react';
import { DesktopOutlined, FileTextOutlined, ToolOutlined, VideoCameraOutlined } from '@ant-design/icons';
import { ScreenCameraIcon } from '../video/ScreenCameraIcon';
import { Button, Checkbox, Input, Select, Tooltip } from 'antd';
import type { Messages } from '../../i18n/messages';
import type { usePermissionTier } from '../../hooks/usePermissionTier';
import { StartLanguageSelect } from './StartLanguageSelect';
import { StartVoiceSelect } from './StartVoiceSelect';
import { SHARED_MEMORY_NAMESPACE, describeRequest, type PermissionTierOption, type SessionPrefs } from '../../store/sessionPrefs';
import { sharedMemoryLabel, type SharedMemoryCount } from '../../utils/sharedMemoryCount';
import { ACCENT, ACCENT_HOVER, ACCENT_SOFT_BG, BG_CONTAINER, BORDER_SUBTLE, FONT_UTILITY, LINE_STRONG, ON_ACCENT, SURFACE_RAISED, TEXT_PRIMARY, TEXT_SECONDARY } from '../../theme/tokens';

/** 面板容器 id（摘要行「会话选项」按钮的 aria-controls 指向它）。 */
export const START_OPTIONS_PANEL_ID = 'cpm-start-options';

function ChannelToggle({ on, disabled, icon, label, hint, onChange }: { on: boolean; disabled?: boolean; icon: ReactNode; label: string; hint?: string; onChange?(next: boolean): void }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      disabled={disabled}
      className="cpm-channel-toggle"
      onClick={() => onChange?.(!on)}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 8,
        height: 36,
        padding: '0 14px 0 12px',
        border: `1px solid ${on ? ACCENT : LINE_STRONG}`,
        borderRadius: 10,
        background: on ? ACCENT_SOFT_BG : BG_CONTAINER,
        color: on ? TEXT_PRIMARY : TEXT_SECONDARY,
        cursor: disabled ? 'not-allowed' : 'pointer',
        font: 'inherit',
        fontSize: 13,
        opacity: disabled ? 0.6 : 1,
      }}
    >
      <span aria-hidden className="cpm-channel-check" style={{ width: 16, height: 16, borderRadius: 4, border: `1.5px solid ${on ? ACCENT : LINE_STRONG}`, background: on ? ACCENT : SURFACE_RAISED, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', color: ON_ACCENT, fontSize: 11 }}>
        {on && '✓'}
      </span>
      {icon}
      {label}
      {hint !== undefined && <span className="cpm-channel-hint" style={{ fontSize: 11, color: on ? ACCENT_HOVER : TEXT_SECONDARY }}>{hint}</span>}
    </button>
  );
}

/** 网格左列标签（列宽 = 最宽那个标签，三行左对齐）。 */
function FieldLabel({ children }: { children: ReactNode }) {
  return <span style={{ fontSize: 12.5, color: TEXT_SECONDARY, whiteSpace: 'nowrap', display: 'inline-flex', alignItems: 'center', gap: 6 }}>{children}</span>;
}

/** 悬停 / 键盘聚焦都出的释义（虚线下划线 + help 光标，标出「这里能看说明」）。 */
function HelpHint({ title, className, children, style }: { title: string; className: string; children: ReactNode; style?: CSSProperties }) {
  return (
    <Tooltip title={title} trigger={['hover', 'focus']}>
      <span tabIndex={0} className={className} style={{ cursor: 'help', borderBottom: '1px dotted currentColor', ...style }}>
        {children}
      </span>
    </Tooltip>
  );
}

const CONTROL_STYLE = { width: '100%', maxWidth: 300 } as const;

export interface StartOptionsPanelProps {
  m: Messages;
  prefs: SessionPrefs;
  permission: ReturnType<typeof usePermissionTier>;
  tiers: PermissionTierOption[];
  /** 共同记忆条数（utils/sharedMemoryCount；记忆接口还没回来时 undefined：下拉只写「共同记忆」）。 */
  memoryCount: SharedMemoryCount | undefined;
  /** 当前前台是 GPT-Live（o5-adapter.dialect=gpt-live）：视频不可用，工具调用走后台委派。 */
  gptLive?: boolean;
}

export function StartOptionsPanel({ m, prefs, permission, tiers, memoryCount, gptLive = false }: StartOptionsPanelProps) {
  const [nsDraft, setNsDraft] = useState('');
  const words = m.start;
  /** 本次实际会不会带视频（GPT-Live 下恒为否；偏好 prefs.video 不动）。 */
  const video = prefs.video && !gptLive;
  return (
    <div
      id={START_OPTIONS_PANEL_ID}
      className="cpm-start-options cpm-card"
      style={{ width: '100%', maxWidth: 560, boxSizing: 'border-box', background: BG_CONTAINER, border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 14, padding: '18px 20px 14px', textAlign: 'left', display: 'flex', flexDirection: 'column', gap: 16 }}
    >
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <ChannelToggle on={prefs.text} icon={<FileTextOutlined />} label={words.channels.text} onChange={(next) => prefs.set('text', next)} />
        {gptLive ? (
          // 禁用的 button 不发鼠标事件，Tooltip 挂在外层 span 上
          <Tooltip title={words.channels.videoUnsupported}>
            <span className="cpm-channel-video-blocked" data-reason="gpt-live" style={{ display: 'inline-flex' }}>
              <ChannelToggle on={false} disabled icon={<VideoCameraOutlined />} label={words.channels.video} />
            </span>
          </Tooltip>
        ) : (
          <ChannelToggle on={video} icon={<VideoCameraOutlined />} label={words.channels.video} hint={prefs.text && video ? words.channels.tripleComingSoon : undefined} onChange={(next) => prefs.set('video', next)} />
        )}
        {gptLive ? (
          <Tooltip title={words.channels.toolCallsGptLive}>
            <span style={{ display: 'inline-flex' }}>
              <ChannelToggle on={prefs.fc} icon={<ToolOutlined />} label={words.channels.toolCalls} onChange={(next) => prefs.set('fc', next)} />
            </span>
          </Tooltip>
        ) : (
          <ChannelToggle on={prefs.fc} icon={<ToolOutlined />} label={words.channels.toolCalls} onChange={(next) => prefs.set('fc', next)} />
        )}
      </div>

      <div className="cpm-start-options-grid" style={{ display: 'grid', gridTemplateColumns: 'max-content minmax(0, 1fr)', columnGap: 16, rowGap: 10, alignItems: 'center' }}>
        <FieldLabel>{words.options.memorySpace}</FieldLabel>
        <Select
          value={prefs.memoryNamespace}
          style={CONTROL_STYLE}
          onChange={(value) => prefs.rememberNamespace(value)}
          options={[
            { value: SHARED_MEMORY_NAMESPACE, label: sharedMemoryLabel(words.options, memoryCount) },
            ...prefs.memoryNamespaces.map((namespace) => ({ value: namespace, label: words.options.separateSpace(namespace) })),
          ]}
          popupRender={(menu) => (
            <div>
              {menu}
              <div style={{ display: 'flex', gap: 6, padding: 8, borderTop: `1px solid ${BORDER_SUBTLE}` }}>
                <Input size="small" placeholder={words.options.newSpacePlaceholder} value={nsDraft} onChange={(event) => setNsDraft(event.target.value)} maxLength={32} />
                <Button
                  size="small"
                  type="primary"
                  disabled={nsDraft.trim() === ''}
                  onClick={() => {
                    prefs.rememberNamespace(nsDraft.trim());
                    setNsDraft('');
                  }}
                >
                  {words.options.useIt}
                </Button>
              </div>
            </div>
          )}
        />
        <FieldLabel>
          {words.options.permission}
          <HelpHint title={words.options.permissionGlobalHint} className="cpm-start-global-tag" style={{ fontSize: 11, lineHeight: '16px', padding: '0 5px', borderRadius: 4, borderBottom: 'none', background: ACCENT_SOFT_BG, color: ACCENT_HOVER }}>
            {words.options.permissionGlobal}
          </HelpHint>
        </FieldLabel>
        <Select
          value={permission.tier}
          style={CONTROL_STYLE}
          loading={permission.saving}
          onChange={(value) => permission.setTier(value)}
          options={tiers.map((item) => ({ value: item.value, label: `${item.label} · ${item.brief}` }))}
        />
        <FieldLabel>{words.options.promptLanguage}</FieldLabel>
        <StartLanguageSelect words={words.options} value={prefs.promptLanguage} style={CONTROL_STYLE} onChange={(next) => prefs.set('promptLanguage', next)} />
        <FieldLabel>
          {m.voices.start.label}
          <HelpHint title={m.voices.start.globalHint} className="cpm-start-global-tag cpm-start-voice-global" style={{ fontSize: 11, lineHeight: '16px', padding: '0 5px', borderRadius: 4, borderBottom: 'none', background: ACCENT_SOFT_BG, color: ACCENT_HOVER }}>
            {words.options.permissionGlobal}
          </HelpHint>
        </FieldLabel>
        <StartVoiceSelect words={m.voices} style={CONTROL_STYLE} />
        <FieldLabel>
          <HelpHint title={m.audio.echo.cancelHint} className="cpm-start-echo-cancel-label">
            {m.audio.echo.cancelLabel}
          </HelpHint>
        </FieldLabel>
        <Select
          className="cpm-start-echo-cancel"
          aria-label={m.audio.echo.cancelLabel}
          value={prefs.echoCancel}
          style={CONTROL_STYLE}
          onChange={(value) => prefs.set('echoCancel', value)}
          options={[
            { value: 'auto', label: m.audio.echo.cancelAuto },
            { value: 'on', label: m.audio.echo.cancelOn },
            { value: 'off', label: m.audio.echo.cancelOff },
          ]}
        />
        {video && (
          <>
            <FieldLabel>{words.options.videoSource}</FieldLabel>
            <Select
              value={prefs.videoSource}
              style={CONTROL_STYLE}
              onChange={(value) => prefs.set('videoSource', value)}
              options={[
                { value: 'camera', label: <span><VideoCameraOutlined /> {words.options.camera}</span> },
                { value: 'screen', label: <span><DesktopOutlined /> {words.options.screenShare}</span> },
                { value: 'screen_camera', label: <span><ScreenCameraIcon /> {words.options.screenWithCamera}</span> },
              ]}
            />
          </>
        )}
      </div>

      <div style={{ display: 'flex', gap: '8px 20px', flexWrap: 'wrap', fontSize: 12.5 }}>
        <Checkbox checked={prefs.muteOnConnect} onChange={(event) => prefs.set('muteOnConnect', event.target.checked)}>
          {words.options.muteOnConnect}
        </Checkbox>
        <Checkbox checked={prefs.shareFullTextWithBackground} onChange={(event) => prefs.set('shareFullTextWithBackground', event.target.checked)}>
          {words.options.shareFullText}
        </Checkbox>
      </div>

      <div className="cpm-start-request" style={{ fontFamily: FONT_UTILITY, fontSize: 11, lineHeight: 1.5, color: TEXT_SECONDARY, opacity: 0.85, borderTop: `1px solid ${BORDER_SUBTLE}`, paddingTop: 10 }}>
        {words.request.label}{' '}
        <HelpHint title={words.request.tooltip} className="cpm-start-request-value" style={{ color: TEXT_PRIMARY }}>
          {describeRequest({ video, fc: prefs.fc })}
        </HelpHint>{' '}
        {words.request.hint}
      </div>
    </div>
  );
}
