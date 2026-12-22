/**
 * 对话页底部语音栏：VU + 麦克风 / 音频设备 / 摄像头 + 打断 + 文本输入（文本通道）+ 上传图片 +「⋯」更多 + 结束会话（最后一位）。
 * - 主次分明：常用的留在外面；次要的画面来源（共享屏幕、屏幕 + 摄像头）收进「⋯」更多（voiceBarMoreItems）——
 *   它们开着时「⋯」按钮高亮，状态不藏；模型没就绪时整组不可用（与外面的控件同一道闸 voiceControlsReady）；
 * - 音频设备按钮（components/audio）：会话中换麦克风不断会话、上行不断流；外放回声风险时带警示小圆点；
 * - 上方是 unit 时间轴（默认可见：单行脉搏条 / 五轨，小箭头切换，可拖高）；左侧「最近 60 秒 · 每格一个 unit」是说明入口，
 *   悬停 / 聚焦看「拍」的释义，单行形态下连同泳道图例（五轨形态图例常驻在轨下）。
 */
import { useEffect, useRef, useState } from 'react';
import { AudioMutedOutlined, AudioOutlined, CloseOutlined, DesktopOutlined, DownOutlined, InfoCircleOutlined, MoreOutlined, SendOutlined, StopOutlined, UpOutlined, VideoCameraOutlined } from '@ant-design/icons';
import { Button, Dropdown, Input, Tooltip, Typography, type MenuProps } from 'antd';
import { useInteractionSessionStore } from '../../store/interactionSession';
import { voiceControlsReady } from '../../store/voiceLink';
import { TIMELINE_HEIGHT, useUiLayout } from '../../store/uiLayout';
import { useDragResize } from '../../hooks/useDragResize';
import { ResizeHandle } from '../../layout/ResizeHandle';
import { UnitTimeline } from '../workspace/UnitTimeline';
import { LaneLegend, TrackLegend } from '../workspace/UnitTimelineParts';
import { VuMeter } from '../VuMeter';
import { AudioDeviceButton } from '../audio/AudioDeviceButton';
import { ScreenCameraIcon } from '../video/ScreenCameraIcon';
import { ImageUploadButton } from './ImageUploadButton';
import { useGlass } from '../../theme/appearance';
import { useMessages, type Messages } from '../../i18n/messages';
import { ACCENT, BG_CONTAINER, BORDER_SUBTLE, FONT_UTILITY, LANE_LABELS, TEXT_SECONDARY } from '../../theme/tokens';

export type VoiceBarMoreKey = 'screen' | 'screenCamera';
type MenuItems = NonNullable<MenuProps['items']>;
const menuKey = (item: MenuItems[number]): string => (item !== null && 'key' in item && item.key !== undefined ? String(item.key) : '');
const menuDisabled = (item: MenuItems[number]): boolean => item !== null && 'disabled' in item && item.disabled === true;

/** 「⋯」更多菜单：次要的画面来源（开着时换成「停止…」）；模型没就绪时整组不可用。纯函数：语音栏与单测共用。 */
export function voiceBarMoreItems(input: { modelReady: boolean; videoSource: string | null }, t: Messages['chat']['voiceBar']): MenuItems {
  return [
    { key: 'screen', icon: <DesktopOutlined />, label: input.videoSource === 'screen' ? t.stopScreenShare : t.shareScreen, disabled: !input.modelReady },
    { key: 'screenCamera', icon: <ScreenCameraIcon />, label: input.videoSource === 'screen_camera' ? t.stopScreenWithCamera : t.shareScreenWithCamera, disabled: !input.modelReady },
  ];
}

export function VoiceBar({ onEndSession, textChannel }: { onEndSession(): void; textChannel: boolean }) {
  const t = useMessages().chat.voiceBar;
  const status = useInteractionSessionStore((state) => state.status);
  const inputPaused = useInteractionSessionStore((state) => state.session?.switching === true || state.session?.active === false);
  // 语音模型侧还在排队 / 建会话（init 预填 system：semantic-v4 实测十几到二十几秒）；老服务端 / gpt-live 不报这项时按就绪处理
  const backendPhase = useInteractionSessionStore((state) => state.session?.backendPhase);
  const units = useInteractionSessionStore((state) => state.units);
  const muted = useInteractionSessionStore((state) => state.muted);
  const micLevel = useInteractionSessionStore((state) => state.micLevel);
  const videoSource = useInteractionSessionStore((state) => state.videoSource);
  const cameraDeviceId = useInteractionSessionStore((state) => state.cameraDeviceId);
  const cameraDevices = useInteractionSessionStore((state) => state.cameraDevices);
  const setMuted = useInteractionSessionStore((state) => state.setMuted);
  const interrupt = useInteractionSessionStore((state) => state.interrupt);
  const openCamera = useInteractionSessionStore((state) => state.openCamera);
  const openScreen = useInteractionSessionStore((state) => state.openScreen);
  const openScreenWithCamera = useInteractionSessionStore((state) => state.openScreenWithCamera);
  const closeVideo = useInteractionSessionStore((state) => state.closeVideo);
  const setCameraDevice = useInteractionSessionStore((state) => state.setCameraDevice);
  const sendText = useInteractionSessionStore((state) => state.sendText);

  const expanded = useUiLayout((state) => state.timelineExpanded);
  const height = useUiLayout((state) => state.timelineHeight);
  const setLayout = useUiLayout((state) => state.set);
  const resize = useDragResize({
    value: height,
    min: TIMELINE_HEIGHT.min,
    max: TIMELINE_HEIGHT.max,
    axis: 'y',
    invert: true,
    onChange: (next) => setLayout('timelineHeight', next),
    onDoubleClick: () => setLayout('timelineHeight', TIMELINE_HEIGHT.initial),
  });
  const [draft, setDraft] = useState('');
  const connected = status === 'connected' && !inputPaused;
  /**
   * 能不能开口 / 动手：连上**且**模型侧已就绪。没就绪时语音栏除「结束会话」外全禁——
   * 这期间说话模型听不到（init 还没完成），让人以为没反应。状态条（LinkStatusBar）同时显示「模型准备中…」。
   */
  const modelReady = voiceControlsReady({ status, inputPaused, ...(backendPhase !== undefined ? { backendPhase } : {}) });
  const latest = units[units.length - 1];
  const glass = useGlass();
  const barRef = useRef<HTMLDivElement | null>(null);

  // 玻璃模式：语音栏浮在活动流上（活动流从栏下穿过），把栏高写给父容器，活动流据此留出底部空白
  useEffect(() => {
    const el = barRef.current;
    const host = el?.parentElement;
    if (!glass || el === null || host === null || host === undefined || typeof ResizeObserver === 'undefined') return undefined;
    const sync = (): void => {
      const stream = host.querySelector<HTMLElement>('.cpm-activity-fill');
      const stuck = stream !== null && stream.scrollHeight - stream.scrollTop - stream.clientHeight < 48;
      host.style.setProperty('--cpm-voicebar-h', `${Math.round(el.offsetHeight)}px`);
      if (stream !== null && stuck) stream.scrollTop = stream.scrollHeight;
    };
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    sync();
    return () => {
      observer.disconnect();
      host.style.removeProperty('--cpm-voicebar-h');
    };
  }, [glass]);

  const submitText = (): void => {
    if (!modelReady || !textChannel || draft.trim() === '') return;
    if (sendText(draft)) setDraft('');
  };
  const moreItems = voiceBarMoreItems({ modelReady, videoSource }, t);
  const onMore = (key: string): void => {
    if (key === 'screen') void (videoSource === 'screen' ? closeVideo() : openScreen());
    else if (key === 'screenCamera') void (videoSource === 'screen_camera' ? closeVideo() : openScreenWithCamera());
  };
  // 收进菜单的画面来源正开着：「⋯」高亮，开着什么一眼可见（停止也在同一个菜单里）
  const moreActive = videoSource === 'screen' || videoSource === 'screen_camera';

  return (
    <div ref={barRef} className="cpm-voicebar" style={{ borderTop: `1px solid ${BORDER_SUBTLE}`, background: BG_CONTAINER, flex: 'none', display: 'flex', flexDirection: 'column' }}>
      {expanded && (
        <ResizeHandle axis="y" dragging={resize.dragging} label={t.resizeTimeline} onMouseDown={resize.handleProps.onMouseDown} onDoubleClick={resize.handleProps.onDoubleClick} />
      )}
      <div style={{ padding: '8px 24px 6px', display: 'flex', flexDirection: 'column', gap: 6, height: expanded ? resize.size : undefined, overflow: 'hidden' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <Tooltip
            trigger={['hover', 'focus']}
            title={
              !expanded ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <span>{t.recentWindow}</span>
                  <LaneLegend style={{ color: 'inherit' }} />
                </div>
              ) : (
                t.recentWindow
              )
            }
          >
            <InfoCircleOutlined tabIndex={0} aria-label={t.recentWindow} className="cpm-unit-legend-entry" style={{ fontSize: 13, color: TEXT_SECONDARY, cursor: 'help', flex: 'none' }} />
          </Tooltip>
          {!expanded && (
            <div style={{ flex: 1, minWidth: 0 }}>
              <UnitTimeline units={units} mode="single" />
            </div>
          )}
          {expanded && <span style={{ flex: 1 }} />}
          <Typography.Text type="secondary" style={{ fontSize: 11, fontFamily: FONT_UTILITY, whiteSpace: 'nowrap' }}>
            {latest !== undefined ? t.beat(latest.unitIndex, (t.lanes as Record<string, string>)[latest.lane] ?? LANE_LABELS[latest.lane] ?? latest.lane) : t.waitingFirstBeat}
          </Typography.Text>
          <Tooltip title={expanded ? t.collapseToSingle : t.expandTracks}>
            <Button size="small" type="text" aria-label={expanded ? t.collapseTimeline : t.expandTimeline} icon={expanded ? <DownOutlined /> : <UpOutlined />} onClick={() => setLayout('timelineExpanded', !expanded)} />
          </Tooltip>
        </div>
        {expanded && (
          <div style={{ flex: 1, minHeight: 0, overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
            <UnitTimeline units={units} mode="tracks" />
            <TrackLegend style={{ paddingLeft: 66 }} />
          </div>
        )}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 24px 14px' }}>
        <VuMeter level={micLevel} muted={muted && modelReady} width={44} height={18} mutedCaption={null} restMarks />
        <Tooltip title={muted ? t.unmute : t.muteTooltip}>
          <Button
            aria-label={muted ? t.unmute : t.mute}
            icon={muted ? <AudioMutedOutlined /> : <AudioOutlined />}
            type={muted ? 'primary' : 'default'}
            danger={muted}
            disabled={!modelReady}
            onClick={() => setMuted(!muted)}
            style={muted ? { fontWeight: 600 } : undefined}
          >
            {muted ? t.muted : undefined}
          </Button>
        </Tooltip>
        <AudioDeviceButton variant="voicebar" />
        <Dropdown
          disabled={!modelReady}
          menu={{
            items: [
              ...cameraDevices.map((device, index) => ({ key: device.deviceId, label: device.label !== '' ? device.label : t.cameraN(index + 1) })),
              ...(cameraDevices.length > 0 ? [{ type: 'divider' as const }] : []),
              { key: '__close', label: t.closeVideo, disabled: videoSource === null },
            ],
            onClick: ({ key }) => {
              if (key === '__close') closeVideo();
              else setCameraDevice(key);
            },
          }}
          trigger={['contextMenu']}
        >
          <Tooltip title={videoSource === 'camera' ? t.closeCameraTooltip : t.openCamera}>
            <Button aria-label={t.camera} icon={<VideoCameraOutlined />} disabled={!modelReady} type={videoSource === 'camera' ? 'primary' : 'default'} onClick={() => (videoSource === 'camera' ? closeVideo() : void openCamera(cameraDeviceId))} />
          </Tooltip>
        </Dropdown>
        <Button type="primary" danger className="cpm-btn-accent" icon={<StopOutlined />} disabled={!modelReady} onClick={interrupt} style={{ fontWeight: 600, background: ACCENT, borderColor: ACCENT }}>
          {t.interrupt}
        </Button>
        <Input
          placeholder={!modelReady && connected ? t.textPreparing : textChannel ? t.textPlaceholder : t.textUnsupported}
          disabled={!modelReady || !textChannel}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onPressEnter={submitText}
          suffix={<SendOutlined style={{ color: TEXT_SECONDARY, cursor: 'pointer' }} onClick={submitText} />}
          style={{ flex: 1, minWidth: 120 }}
          aria-label={t.textInput}
        />
        <ImageUploadButton disabled={!modelReady} />
        <Dropdown trigger={['click']} placement="topRight" disabled={!modelReady} menu={{ items: moreItems, onClick: ({ key }) => onMore(key) }}>
          <Tooltip title={t.more}>
            <Button
              className="cpm-voicebar-more"
              aria-label={t.more}
              icon={<MoreOutlined />}
              disabled={!modelReady}
              type={moreActive ? 'primary' : 'default'}
              data-menu-keys={moreItems.map(menuKey).join(' ')}
              data-menu-disabled={moreItems.filter(menuDisabled).map(menuKey).join(' ')}
            />
          </Tooltip>
        </Dropdown>
        <Button danger icon={<CloseOutlined />} onClick={onEndSession} disabled={status === 'idle'}>
          {t.endSession}
        </Button>
      </div>
    </div>
  );
}
