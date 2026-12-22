/**
 * 活动流的只读渲染件（对话页活动流与回放页对话流共用同一套，不另起一套）：
 * 行容器（隐式时间戳：右侧等宽小字，悬停 / 键盘聚焦才显；title 兜底无 hover 环境）、对话气泡、小徽标（未转写）、
 * ▶ 回放钮 / 语音段播放条 / 有转写语音段的悬停弹层、系统提示行（链路报错 = 一句人话 +「详情」展开原文，见 noticeKindOf）。
 * 过程组（思考 / 芯片 / 中间消息 / 返回标记四合一）在 ProcessGroupView.tsx；时间分隔线在 TimeGapLine.tsx。
 * 文案走文案包 activity 面（系统提示行的报错人话在 replay.notice——系统提示只在回放页出现）；回放通道状态由 hooks/useUtterancePlayback 提供。
 */
import { useState, type ReactNode } from 'react';
import { InfoCircleOutlined, PauseCircleOutlined, PlayCircleOutlined } from '@ant-design/icons';
import { Popover, Tag, Tooltip, Typography } from 'antd';
import { intlTag, useLocale, type Locale } from '../../i18n/locale';
import { useMessages } from '../../i18n/messages';
import { AI_CONTENT_LABEL, contentLabellingEnabled } from '../compliance/contentLabel';
import type { PlaybackPart, UtterancePlayback } from '../../hooks/useUtterancePlayback';
import { ACCENT, ACCENT_SOFT_BG, BORDER_SUBTLE, FONT_UTILITY, RADIUS_BASE, SURFACE_SUBTLE, TEXT_SECONDARY } from '../../theme/tokens';

/** HH:mm:ss（当前语言的 Intl 标签）：活动条目的隐式时间戳。 */
export const formatRowTime = (ts: number, locale: Locale): string =>
  new Date(ts).toLocaleTimeString(intlTag(locale), { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

/** 右侧时间戳列宽（HH:mm:ss 等宽 11px 的宽度）：常驻占位、悬停才显字，行宽不随悬停跳动。 */
export const ROW_TIME_WIDTH = 58;

/** 语音段时长短格式（不足 1 秒写 ms，否则一位小数的秒）：播放条与悬停弹层同一口径。 */
export const formatVoiceDuration = (ms: number): string => (ms >= 1_000 ? `${(ms / 1_000).toFixed(1)} s` : `${ms} ms`);

/**
 * 活动行：内容 + 右侧隐式时间戳（`.cpm-row-time` 默认 opacity 0，`.cpm-activity-row:hover / :focus-within` 显示，
 * 样式在 index.css）；<time> 常驻 DOM、带 dateTime 与 title，读屏与无 hover 的触屏都读得到。
 */
export function ActivityRow({ ts, id, highlighted = false, children }: { ts: number; id?: string; highlighted?: boolean; children: ReactNode }) {
  const locale = useLocale();
  const words = useMessages().activity.time;
  const clock = formatRowTime(ts, locale);
  return (
    <div
      className="cpm-activity-row"
      data-activity-id={id}
      style={{ display: 'flex', gap: 8, marginBottom: 6, alignItems: 'flex-start', borderRadius: 8, background: highlighted ? ACCENT_SOFT_BG : undefined, transition: 'background .3s' }}
    >
      <div style={{ flex: 1, minWidth: 0 }}>{children}</div>
      <time
        className="cpm-row-time"
        dateTime={Number.isFinite(ts) ? new Date(ts).toISOString() : undefined}
        title={words.at(clock)}
        style={{ flex: 'none', width: ROW_TIME_WIDTH, textAlign: 'right', fontSize: 11, color: TEXT_SECONDARY, fontFamily: FONT_UTILITY, lineHeight: '20px', paddingRight: 2 }}
      >
        {clock}
      </time>
    </div>
  );
}

/** 对话气泡容器：用户（我）居右暖底、助手居左浅底；角色不再写字，左右对齐已表意，读屏用 aria-label。 */
export function ActivityBubble({ role, label, children }: { role: 'assistant' | 'user'; label: string; children: ReactNode }) {
  const isUser = role === 'user';
  return (
    <div style={{ display: 'flex', justifyContent: isUser ? 'flex-end' : 'flex-start' }}>
      <div
        role="group"
        aria-label={label}
        className={isUser ? 'cpm-bubble cpm-bubble-user' : 'cpm-bubble cpm-bubble-assistant'}
        style={{ maxWidth: '82%', background: isUser ? ACCENT_SOFT_BG : SURFACE_SUBTLE, borderRadius: RADIUS_BASE, padding: '6px 10px' }}
      >
        {/* AI 身份标签：只在承担境内发行合规义务的发行版出（判断读发行口径，不认发行版身份），没有用户开关 */}
        {!isUser && contentLabellingEnabled() && <strong style={{ display: 'block', fontSize: 11, color: TEXT_SECONDARY, marginBottom: 4 }}>{AI_CONTENT_LABEL}</strong>}
        {children}
      </div>
    </div>
  );
}

/** 气泡里的小徽标（未转写）。 */
export function SmallTag({ children }: { children: ReactNode }) {
  return (
    <Tag style={{ fontSize: 10, lineHeight: '16px', marginInlineEnd: 0, color: TEXT_SECONDARY, borderColor: BORDER_SUBTLE, background: 'transparent' }}>{children}</Tag>
  );
}

const iconButtonStyle = (disabled: boolean, playing: boolean, fontSize: number): React.CSSProperties => ({
  border: 'none',
  background: 'transparent',
  padding: 0,
  lineHeight: 1,
  cursor: disabled ? 'not-allowed' : 'pointer',
  color: playing ? ACCENT : TEXT_SECONDARY,
  opacity: disabled ? 0.35 : 1,
  fontSize,
});

/** 文字气泡的 ▶ 回放钮（关联失败 / 无音频 / 实时口播中 → 禁用态 + 说明）。 */
export function PlayButton({
  uttId,
  hasAudio,
  parts,
  who,
  playback,
  yielding,
}: {
  /** 按时间窗关联到的录音段（undefined=未落库；合并气泡是首段 id）。 */
  uttId: string | undefined;
  hasAudio: boolean;
  /** 合并气泡的组成段（依次连播；缺省只放 uttId 这一段）。 */
  parts?: readonly PlaybackPart[];
  who: string;
  playback: UtterancePlayback;
  yielding: boolean;
}) {
  const words = useMessages().activity.playback;
  const playable = uttId !== undefined && hasAudio;
  const playing = uttId !== undefined && playback.playingId === uttId;
  const disabled = !playable || yielding;
  const hint = yielding ? words.yielding : uttId === undefined ? words.notStored : !hasAudio ? words.noAudioText : playing ? words.pause : words.playUtterance;
  return (
    <Tooltip title={hint}>
      <button type="button" aria-label={words.utteranceAria(who, playing)} disabled={disabled} onClick={() => uttId !== undefined && playback.toggle(uttId, parts)} style={iconButtonStyle(disabled, playing, 14)}>
        {playing ? <PauseCircleOutlined /> : <PlayCircleOutlined />}
      </button>
    </Tooltip>
  );
}

/** 语音段的 ▶/⏸ 钮（共用回放通道；parts 给了就依次连播；无音频 / 实时口播中 → 禁用态 + 说明）。 */
function VoicePlayButton({ uttId, hasAudio, parts, playback, yielding, size }: { uttId: string; hasAudio: boolean; parts?: readonly PlaybackPart[]; playback: UtterancePlayback; yielding: boolean; size: number }) {
  const words = useMessages().activity.playback;
  const playing = playback.playingId === uttId;
  const disabled = !hasAudio || yielding;
  const hint = yielding ? words.yielding : !hasAudio ? words.noAudio : playing ? words.pause : words.playVoice;
  return (
    <Tooltip title={hint}>
      <button type="button" aria-label={words.voiceAria(playing)} disabled={disabled} onClick={() => playback.toggle(uttId, parts)} style={iconButtonStyle(disabled, playing, size)}>
        {playing ? <PauseCircleOutlined /> : <PlayCircleOutlined />}
      </button>
    </Tooltip>
  );
}

/** 语音段气泡的播放条：▶/⏸ + 进度轨 + 时长（没有转写文字时才出；共用回放通道）。 */
export function VoiceSegmentBar({ uttId, hasAudio, durationMs, parts, playback, yielding }: { uttId: string; hasAudio: boolean; durationMs: number; parts?: readonly PlaybackPart[]; playback: UtterancePlayback; yielding: boolean }) {
  const playing = playback.playingId === uttId;
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 150 }}>
      <VoicePlayButton uttId={uttId} hasAudio={hasAudio} parts={parts} playback={playback} yielding={yielding} size={16} />
      <span aria-hidden style={{ flex: 1, minWidth: 72, height: 4, borderRadius: 2, background: BORDER_SUBTLE, overflow: 'hidden' }}>
        <span style={{ display: 'block', height: '100%', width: `${playing ? Math.round(playback.progress * 100) : 0}%`, background: ACCENT }} />
      </span>
      <Typography.Text type="secondary" style={{ fontSize: 11, fontFamily: FONT_UTILITY, flex: 'none' }}>
        {formatVoiceDuration(durationMs)}
      </Typography.Text>
    </span>
  );
}

/** 有转写语音段的悬停弹层内容：▶（有音频才放）+ 时长（不标来源）。 */
export function VoiceMeta({ uttId, hasAudio, durationMs, playback, yielding }: { uttId: string; hasAudio: boolean; durationMs: number; playback: UtterancePlayback; yielding: boolean }) {
  const duration = durationMs > 0 ? formatVoiceDuration(durationMs) : undefined;
  return (
    <span className="cpm-voice-meta" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, lineHeight: '20px', color: TEXT_SECONDARY, whiteSpace: 'nowrap' }}>
      {hasAudio && <VoicePlayButton uttId={uttId} hasAudio playback={playback} yielding={yielding} size={14} />}
      {duration !== undefined && <span>{duration}</span>}
    </span>
  );
}

/**
 * 有转写的语音段：气泡里只留文案；▶ · 时长收进悬停弹层（antd Popover，鼠标可移进弹层点 ▶，
 * 移开即收——与话语气泡悬停元信息同一口径，回放中移开照常收起，再悬停可暂停）。
 * 弹层既无音频又无时长时不挂弹层。
 */
export function TranscribedVoice({ text, uttId, hasAudio, durationMs, playback, yielding }: { text: string; uttId: string; hasAudio: boolean; durationMs: number; playback: UtterancePlayback; yielding: boolean }) {
  const body = (
    <div className="cpm-voice-text" style={{ fontSize: 13, lineHeight: 1.6, whiteSpace: 'pre-wrap' }}>
      {text}
    </div>
  );
  if (!hasAudio && durationMs <= 0) return body;
  return (
    <Popover
      placement="topRight"
      mouseEnterDelay={0.3}
      content={<VoiceMeta uttId={uttId} hasAudio={hasAudio} durationMs={durationMs} playback={playback} yielding={yielding} />}
    >
      {body}
    </Popover>
  );
}

/**
 * 系统提示的类别（只看服务端原文，服务端原文固定是中文、前缀稳定——core interaction-bridge 的 session.state.error 与
 * session-transcript 的提示行）：
 * - prompt：后台授权请求 / 提问的留痕（【授权请求】… /【后台提问】…），照原文显示；
 * - 链路报错：未配置 / 配置有误 / 连不上 / 中途断开 / 会话切换失败 / 通道被占用 / 会话接入停用 / 依赖未就绪——
 *   显示成一句人话 +「详情」展开原文（原文可能带配置键或本机路径）；
 * - other：认不出的提示，照原文显示（认不准就不替它改口）。
 */
export type NoticeKind = 'prompt' | 'unconfigured' | 'misconfigured' | 'unreachable' | 'closed' | 'switchFailed' | 'busy' | 'disabled' | 'unavailable' | 'other';
export type ErrorNoticeKind = Exclude<NoticeKind, 'prompt' | 'other'>;

/** 前缀 → 类别（按序匹配：「会话切换失败：语音模型配置有误」归配置有误，比「会话切换失败」先认）。 */
const NOTICE_PATTERNS: ReadonlyArray<readonly [NoticeKind, RegExp]> = [
  ['prompt', /^【(授权请求|后台提问)】/],
  ['unconfigured', /^语音模型未配置/],
  ['misconfigured', /^(会话切换失败：)?语音模型配置有误/],
  ['unreachable', /^连不上语音模型/],
  ['switchFailed', /^(会话切换失败|切换连接关闭|增量交接失败)/],
  ['closed', /^(与语音模型的连接已断开|语音模型关闭了会话)/],
  ['busy', /^语音模型通道被占用/],
  ['unavailable', /^语音会话依赖的服务未就绪/],
  ['disabled', /^「[^」]+」已停用（/],
];

export function noticeKindOf(text: string): NoticeKind {
  const head = text.trimStart();
  return NOTICE_PATTERNS.find(([, pattern]) => pattern.test(head))?.[0] ?? 'other';
}

export function isErrorNotice(kind: NoticeKind): kind is ErrorNoticeKind {
  return kind !== 'prompt' && kind !== 'other';
}

const linkButton: React.CSSProperties = { border: 0, background: 'transparent', padding: 0, marginLeft: 8, cursor: 'pointer', color: ACCENT, fontSize: 12, fontFamily: 'inherit' };

/** 「详情」开关 + 展开后的服务端原文（等宽小字、保留换行；回放页空状态与系统提示行共用）。 */
export function RawDetails({ raw, labels, inline = false }: { raw: string; labels: { details: string; hideDetails: string }; /** 接在一句话后面（左边留空隙）。 */ inline?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="cpm-raw-details-toggle" aria-expanded={open} onClick={() => setOpen((prev) => !prev)} style={inline ? linkButton : { ...linkButton, marginLeft: 0 }}>
        {open ? labels.hideDetails : labels.details}
      </button>
      {open && (
        <div className="cpm-raw-details" style={{ marginTop: 4, padding: '6px 8px', borderRadius: 6, background: SURFACE_SUBTLE, fontFamily: FONT_UTILITY, fontSize: 11.5, whiteSpace: 'pre-wrap', wordBreak: 'break-word', textAlign: 'left' }}>
          {raw}
        </div>
      )}
    </>
  );
}

/**
 * 系统提示行（会话里的提示 / 状态说明）：弱化，不当成任何一方的话。链路报错换成一句人话 +「详情」展开原文；
 * 授权 / 提问留痕与认不出的提示照原文。
 */
export function NoticeLine({ text }: { text: string }) {
  const m = useMessages();
  const kind = noticeKindOf(text);
  const words = m.replay.notice;
  return (
    <div role="note" aria-label={m.activity.notice} data-notice-kind={kind} style={{ display: 'flex', gap: 6, alignItems: 'flex-start', fontSize: 12, color: TEXT_SECONDARY, lineHeight: 1.6 }}>
      <InfoCircleOutlined style={{ fontSize: 12, marginTop: 4, flex: 'none' }} />
      {isErrorNotice(kind) ? (
        <div style={{ flex: 1, minWidth: 0 }}>
          <span>{words.kinds[kind]}</span>
          <RawDetails raw={text} labels={words} inline />
        </div>
      ) : (
        <span style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{text}</span>
      )}
    </div>
  );
}
