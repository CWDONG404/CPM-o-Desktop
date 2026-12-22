/**
 * 「音频设备」面板（AudioDeviceButton 的弹层内容；开始页麦克风旁与对话页语音栏共用）：
 * - 输入（麦克风）下拉：跟随系统默认（带系统此刻的默认设备名）+ 枚举到的麦克风；选中即记住，会话中立即换采集管线；
 *   下面是输入电平（会话中读会话电平，没会话时临时开一路探针），确认选对了麦克风；
 * - 输出：浏览器支持 setSinkId 时同样一个下拉（Chrome / Edge，含 Windows 桌面客户端的 WebView2）；不支持（macOS / Linux 桌面客户端、
 *   Safari）显示「输出跟随系统：xx」，桌面客户端给「打开声音设置」按钮（按系统措辞：macOS「系统设置 › 声音」/ Windows「声音设置」；
 *   Linux 没有统一入口不给按钮），浏览器里与 Linux 只给文字提示；打开失败按机器码 AppDesktopErrorCode 渲染（messages.desktop.errors）；
 * - 「当前输入 / 当前输出」（CPM-o Desktop 指定了设备以它为准）+ 外放回声提示（内置麦克风 + 内置扬声器）+ 所选设备未连接提示。
 * 视图 AudioDevicePanelView 是纯展示（数据全走 props，test/audio-device-panel.test.tsx 静态渲染）；AudioDevicePanel 接 store / 查询。
 */
import { SettingOutlined } from '@ant-design/icons';
import { Alert, Button, Select, Typography, message } from 'antd';
import { openSoundSettings } from '../../api/system';
import { desktopActionReason, hostOsOf, soundSettingsOsOf, type SoundSettingsOs } from '../../desktop/platform';
import { useAppInfo } from '../../desktop/useAppInfo';
import { useAudioDeviceSummary, useMicLevelMeter, useSystemAudioDevices, type MicLevelMeter } from '../../hooks/useAudioDevices';
import { useMessages, type Messages } from '../../i18n/messages';
import type { AudioDeviceOption } from '../../store/audioDevices';
import { resolveEchoCancelActive, type AudioDeviceSummary, type CurrentAudioDevice } from '../../store/audioEcho';
import { useSessionPrefs, type EchoCancelPref } from '../../store/sessionPrefs';
import { useInteractionSessionStore } from '../../store/interactionSession';
import { BORDER_SUBTLE, TEXT_SECONDARY } from '../../theme/tokens';
import { VuMeter } from '../VuMeter';

type Words = Messages['audio'];

/** 下拉里「跟随系统默认」的取值（真设备 id 不会是这个）。 */
export const FOLLOW_SYSTEM = '__system__';
const PANEL_WIDTH = 320;
const ALERT_STYLE = { padding: '6px 10px', fontSize: 12 } as const;

/** 设备显示名：名字 +（连接方式）；不知道设备时回 fallback。 */
export function formatAudioDevice(device: CurrentAudioDevice | undefined, words: Words, fallback: string): string {
  if (device === undefined) return fallback;
  return device.transport !== undefined ? words.current.withTransport(device.name, words.transport[device.transport]) : device.name;
}

/** 下拉选项：跟随系统默认（带系统默认设备名）+ 设备（没名字时「麦克风 N」）+ 选中了但没连上的那个（禁用）。 */
export function audioDeviceOptions(input: {
  devices: readonly AudioDeviceOption[];
  selected: string | undefined;
  selectedLabel: string | undefined;
  systemDefaultName: string | undefined;
  words: Words['input'] | Words['output'];
  notConnected: (name: string) => string;
}): Array<{ value: string; label: string; disabled?: boolean }> {
  const { words } = input;
  const options: Array<{ value: string; label: string; disabled?: boolean }> = [
    { value: FOLLOW_SYSTEM, label: input.systemDefaultName !== undefined ? words.followSystemWith(input.systemDefaultName) : words.followSystem },
    ...input.devices.map((device, index) => ({ value: device.deviceId, label: device.label !== '' ? device.label : words.deviceN(index + 1) })),
  ];
  if (input.selected !== undefined && !input.devices.some((device) => device.deviceId === input.selected)) {
    options.push({ value: input.selected, label: input.notConnected(input.selectedLabel !== undefined && input.selectedLabel !== '' ? input.selectedLabel : input.selected), disabled: true });
  }
  return options;
}

function meterCaption(meter: MicLevelMeter, words: Words['input']): string {
  if (meter.error !== null) return words.probeFailed(meter.error);
  if (meter.muted) return words.levelMuted;
  if (meter.unavailable) return words.levelUnavailable;
  return words.levelHint;
}

export interface AudioDevicePanelViewProps {
  words: Words;
  micDevices: readonly AudioDeviceOption[];
  micDeviceId: string | undefined;
  micDeviceLabel: string | undefined;
  speakerDevices: readonly AudioDeviceOption[];
  speakerDeviceId: string | undefined;
  speakerDeviceLabel: string | undefined;
  sinkSupported: boolean;
  /** 能一键打开声音设置的桌面客户端所在系统（按它措辞按钮）；null = 浏览器里 / Linux 桌面客户端，只给文字提示。 */
  soundSettings: SoundSettingsOs | null;
  /** 系统此刻的默认输入 / 输出设备名（拿不到时 undefined）。 */
  systemDefaultInput: string | undefined;
  systemDefaultOutput: string | undefined;
  summary: AudioDeviceSummary;
  meter: MicLevelMeter;
  /** 公放回声消除偏好（auto/on/off；软件 AEC，保留打断）。 */
  echoCancel: EchoCancelPref;
  onSelectMic(deviceId: string | undefined): void;
  onSelectSpeaker(deviceId: string | undefined): void;
  onSelectEchoCancel(pref: EchoCancelPref): void;
  onOpenSoundSettings(): void;
}

export function AudioDevicePanelView(props: AudioDevicePanelViewProps) {
  const { words, summary } = props;
  const toChoice = (value: string): string | undefined => (value === FOLLOW_SYSTEM ? undefined : value);
  const outputName = formatAudioDevice(summary.output, words, '');
  return (
    <div className="cpm-audio-panel" style={{ width: PANEL_WIDTH, maxWidth: '80vw', display: 'flex', flexDirection: 'column', gap: 12, fontSize: 12.5 }}>
      <section style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <Typography.Text strong style={{ fontSize: 12.5 }}>
          {words.input.label}
        </Typography.Text>
        <Select
          size="small"
          aria-label={words.input.label}
          value={props.micDeviceId ?? FOLLOW_SYSTEM}
          onChange={(value: string) => props.onSelectMic(toChoice(value))}
          options={audioDeviceOptions({ devices: props.micDevices, selected: props.micDeviceId, selectedLabel: props.micDeviceLabel, systemDefaultName: props.systemDefaultInput, words: words.input, notConnected: words.current.notConnected })}
          style={{ width: '100%' }}
        />
        <VuMeter level={props.meter.level} muted={props.meter.muted} height={6} mutedCaption={null} />
        <Typography.Text type={props.meter.error !== null ? 'danger' : 'secondary'} style={{ fontSize: 11.5 }}>
          {meterCaption(props.meter, words.input)}
        </Typography.Text>
      </section>
      <section style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <Typography.Text strong style={{ fontSize: 12.5 }}>
          {words.output.label}
        </Typography.Text>
        {props.sinkSupported ? (
          <Select
            size="small"
            aria-label={words.output.label}
            value={props.speakerDeviceId ?? FOLLOW_SYSTEM}
            onChange={(value: string) => props.onSelectSpeaker(toChoice(value))}
            options={audioDeviceOptions({ devices: props.speakerDevices, selected: props.speakerDeviceId, selectedLabel: props.speakerDeviceLabel, systemDefaultName: props.systemDefaultOutput, words: words.output, notConnected: words.current.notConnected })}
            style={{ width: '100%' }}
          />
        ) : (
          <div className="cpm-audio-output-follow" style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <span>{outputName !== '' ? words.output.unsupportedWith(outputName) : words.output.unsupported}</span>
            {props.soundSettings !== null ? (
              <Button size="small" type="link" icon={<SettingOutlined />} onClick={props.onOpenSoundSettings} style={{ padding: 0, alignSelf: 'flex-start' }}>
                {words.output.openSoundSettings[props.soundSettings]}
              </Button>
            ) : (
              <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
                {words.output.browserHint}
              </Typography.Text>
            )}
          </div>
        )}
      </section>
      <div className="cpm-audio-current" style={{ borderTop: `1px solid ${BORDER_SUBTLE}`, paddingTop: 10, display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '4px 10px', fontSize: 12 }}>
        <span style={{ color: TEXT_SECONDARY }}>{words.current.input}</span>
        <span>{formatAudioDevice(summary.input, words, words.input.followSystem)}</span>
        <span style={{ color: TEXT_SECONDARY }}>{words.current.output}</span>
        <span>{formatAudioDevice(summary.output, words, words.output.followSystem)}</span>
      </div>
      <section className="cpm-audio-echo-cancel" style={{ display: 'flex', flexDirection: 'column', gap: 6, borderTop: `1px solid ${BORDER_SUBTLE}`, paddingTop: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
          <Typography.Text strong style={{ fontSize: 12.5 }}>
            {words.echo.cancelLabel}
          </Typography.Text>
          <Select
            size="small"
            aria-label={words.echo.cancelLabel}
            value={props.echoCancel}
            onChange={(value: EchoCancelPref) => props.onSelectEchoCancel(value)}
            options={[
              { value: 'auto', label: words.echo.cancelAuto },
              { value: 'on', label: words.echo.cancelOn },
              { value: 'off', label: words.echo.cancelOff },
            ]}
            style={{ width: 132 }}
          />
        </div>
        {summary.echoRisk &&
          (resolveEchoCancelActive(props.echoCancel, summary.echoRisk) ? (
            <Alert type="success" showIcon message={words.echo.cancelActive} style={ALERT_STYLE} />
          ) : (
            <Alert type="warning" showIcon message={words.echo.body} style={ALERT_STYLE} />
          ))}
      </section>
      {summary.inputMissing !== undefined && <Alert type="info" showIcon message={words.input.missing(summary.inputMissing)} style={ALERT_STYLE} />}
      {summary.outputMissing !== undefined && <Alert type="info" showIcon message={words.output.missing(summary.outputMissing)} style={ALERT_STYLE} />}
    </div>
  );
}

/** 接 store / 查询的面板（open = 弹层开着：没会话时才开电平探针、系统设备 10 秒刷新）。 */
export function AudioDevicePanel({ open, summary }: { open: boolean; summary: AudioDeviceSummary }) {
  const m = useMessages();
  const words = m.audio;
  const info = useAppInfo().data;
  const soundSettings = info?.desktop === true ? soundSettingsOsOf(hostOsOf(info.platform)) : null;
  const system = useSystemAudioDevices({ panelOpen: open });
  const meter = useMicLevelMeter(open);
  const micDevices = useInteractionSessionStore((state) => state.micDevices);
  const micDeviceId = useInteractionSessionStore((state) => state.micDeviceId);
  const micDeviceLabel = useInteractionSessionStore((state) => state.micDeviceLabel);
  const speakerDevices = useInteractionSessionStore((state) => state.speakerDevices);
  const speakerDeviceId = useInteractionSessionStore((state) => state.speakerDeviceId);
  const speakerDeviceLabel = useInteractionSessionStore((state) => state.speakerDeviceLabel);
  const sinkSupported = useInteractionSessionStore((state) => state.sinkSupported);
  const setMicDevice = useInteractionSessionStore((state) => state.setMicDevice);
  const setSpeakerDevice = useInteractionSessionStore((state) => state.setSpeakerDevice);
  const echoCancel = useSessionPrefs((state) => state.echoCancel);
  const setEchoCancel = useSessionPrefs((state) => state.set);
  return (
    <AudioDevicePanelView
      words={words}
      micDevices={micDevices}
      micDeviceId={micDeviceId}
      micDeviceLabel={micDeviceLabel}
      speakerDevices={speakerDevices}
      speakerDeviceId={speakerDeviceId}
      speakerDeviceLabel={speakerDeviceLabel}
      sinkSupported={sinkSupported}
      soundSettings={soundSettings}
      systemDefaultInput={system?.supported === true ? system.defaultInput?.name : undefined}
      systemDefaultOutput={system?.supported === true ? system.defaultOutput?.name : undefined}
      summary={summary}
      meter={meter}
      echoCancel={echoCancel}
      onSelectMic={(deviceId) => void setMicDevice(deviceId)}
      onSelectSpeaker={setSpeakerDevice}
      onSelectEchoCancel={(pref) => setEchoCancel('echoCancel', pref)}
      onOpenSoundSettings={() => {
        openSoundSettings().catch((cause: unknown) => void message.error(words.output.openFailed(desktopActionReason(cause, m.desktop.errors))));
      }}
    />
  );
}
