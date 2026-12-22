/**
 * 设置 › 权限与安全 › 声纹锁 · 「我的声纹」卡（挂在默认模型卡下方；高级设置弹窗里随模型卡一起出现）：
 * - 账号级声纹：主动录一段自己的声音注册，所有新会话一建门就冻结为主人声纹，开场即可信，不再靠「会话首句谁说满判定」；
 * - 已录入：头部绿 Tag + 摘要「已录入（约 N 秒 · 录于 时间）」+「重新录音」「删除」（删除走 Popconfirm）；
 *   维度与当前模型不符 → 橙 Tag「已失效」，提示重录；
 * - 未录入：说明 + 「开始录音」；录音中：进度条 + 倒计时（录满约 VOICEPRINT_TARGET_SEC 秒自动停）+「停止」；
 * - 模型未就绪（未安装 / 引擎加载失败）：录音按钮禁用并提示先去上方模型卡下载 / 修复。
 * 所有用户可见文案走 m.settings.speakerLock.voiceprint；成功 / 失败 / 太短 / 麦克风打不开用 antd message 透出（后端失败透出原因）。
 */
import type { ReactNode } from 'react';
import { AudioOutlined, DeleteOutlined } from '@ant-design/icons';
import { Button, Card, Popconfirm, Progress, Space, Tag, message, notification } from 'antd';
import { useSpeakerLockStatus } from '../../hooks/useSpeakerLockModel';
import { MicDeniedAction } from '../microphone/MicDeniedAction';
import { micErrorOf } from '../../utils/micMedia';
import { VOICEPRINT_MIN_SEC, useSpeakerVoiceprint } from '../../hooks/useSpeakerVoiceprint';
import { useMessages } from '../../i18n/messages';
import { FONT_UTILITY, STATUS_OK, STATUS_WARNING, TEXT_SECONDARY } from '../../theme/tokens';
import type { SpeakerLockVoiceprintInfo } from '../../types/api';

/** 录入时间（本机时区，可读）。导出供单测取同一份格式。 */
export function formatVoiceprintTime(ms: number): string {
  return new Date(ms).toLocaleString();
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function SpeakerVoiceprintCard() {
  const t = useMessages().settings.speakerLock.voiceprint;
  const { data: status } = useSpeakerLockStatus();
  const recorder = useSpeakerVoiceprint({
    onTooShort: () => void message.warning(t.tooShort(VOICEPRINT_MIN_SEC)),
    onMicError: (error) => {
      // 权限被拒：常驻通知 + 「打开麦克风权限设置」按钮（macOS TCC 拒过一次就不再弹窗，notoast 给不了出路）
      if (micErrorOf(error) === 'mic-denied') {
        notification.error({
          key: 'voiceprint-mic-trouble',
          duration: 0,
          message: t.micDeniedTitle,
          description: <MicDeniedAction />,
        });
        return;
      }
      void message.error(t.micFailed(errorText(error)));
    },
    onEnrolled: () => void message.success(t.enrolledToast),
    onEnrollError: (error) => void message.error(errorText(error)),
  });
  // 模型卡已就同一查询（/speaker-lock/status）报读取中 / 读取失败，这里安静等它拿到状态再出卡。
  if (status === undefined) return null;
  // 旧版 admin-server 不返回 voiceprint 字段：不出这张卡（随模型卡挂载时模型卡照常）。
  const vp = status.voiceprint as SpeakerLockVoiceprintInfo | undefined;
  if (vp === undefined) return null;
  const modelReady = status.model.state === 'installed' && status.engine.state !== 'failed';
  const stale = vp.enrolled && status.model.state === 'installed' && vp.dim !== status.model.dim;
  const recording = recorder.phase === 'recording';
  const encoding = recorder.phase === 'encoding';
  const percent = Math.min(100, Math.round((recorder.recordedSec / recorder.targetSec) * 100));

  const recordButton = (label: string, dataAction: string): ReactNode => (
    <Button
      size="small"
      type="primary"
      icon={<AudioOutlined />}
      disabled={!modelReady || encoding}
      loading={encoding}
      className="cpm-voiceprint-action"
      data-action={dataAction}
      onClick={recorder.start}
    >
      {label}
    </Button>
  );
  const removeButton = (
    <Popconfirm
      title={t.removeConfirm}
      okButtonProps={{ danger: true }}
      onConfirm={() =>
        recorder.clear.mutate(undefined, {
          onSuccess: () => void message.success(t.removedToast),
          onError: (error) => void message.error(errorText(error)),
        })
      }
    >
      <Button size="small" danger icon={<DeleteOutlined />} disabled={encoding || recorder.clear.isPending} className="cpm-voiceprint-action" data-action="remove">
        {t.remove}
      </Button>
    </Popconfirm>
  );

  const extra: ReactNode = recording ? (
    <Button size="small" danger className="cpm-voiceprint-action" data-action="stop" onClick={recorder.stop}>
      {t.stop}
    </Button>
  ) : vp.enrolled ? (
    <Space size={4}>
      {recordButton(t.reRecord, 'reRecord')}
      {removeButton}
    </Space>
  ) : (
    recordButton(t.start, 'start')
  );

  return (
    <Card
      size="small"
      className="cpm-voiceprint-card"
      data-enrolled={vp.enrolled ? '1' : '0'}
      data-recording={recording ? '1' : '0'}
      style={{ margin: '4px 0 10px' }}
      styles={{ body: { padding: '8px 12px' } }}
      title={
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontWeight: 500 }}>
          <span className="cpm-voiceprint-title">{t.title}</span>
          <Tag color={stale ? 'orange' : vp.enrolled ? 'green' : 'default'} style={{ margin: 0 }}>
            {stale ? t.staleTag : vp.enrolled ? t.enrolledTag : t.notEnrolledTag}
          </Tag>
        </span>
      }
      extra={extra}
    >
      {recording ? (
        <div className="cpm-voiceprint-progress" style={{ marginBottom: 4 }}>
          <Progress percent={percent} size="small" status="active" showInfo={false} />
          <div style={{ fontSize: 11, color: TEXT_SECONDARY, fontFamily: FONT_UTILITY }}>{t.recording(recorder.recordedSec.toFixed(1), recorder.targetSec)}</div>
        </div>
      ) : stale ? (
        <div className="cpm-voiceprint-summary" style={{ fontSize: 12, color: STATUS_WARNING, lineHeight: '20px' }}>{t.stale}</div>
      ) : vp.enrolled ? (
        <div className="cpm-voiceprint-summary" style={{ fontSize: 12, color: STATUS_OK, lineHeight: '20px' }}>
          {t.enrolled(Math.round(vp.enrolledSec), formatVoiceprintTime(vp.updatedAt))}
        </div>
      ) : (
        <div className="cpm-voiceprint-intro" style={{ fontSize: 12, color: TEXT_SECONDARY, lineHeight: '20px' }}>{t.intro}</div>
      )}
      {!recording && !modelReady && <div className="cpm-voiceprint-hint" style={{ fontSize: 12, color: STATUS_WARNING, lineHeight: '20px' }}>{t.modelNotReady}</div>}
    </Card>
  );
}
