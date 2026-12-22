/**
 * 设置 › 音色 分组里音色库区块的视图（纯 props，单测静态渲染）：
 * 标题行「音色」（hideTitle 时不出，分组头已写着）+ 右侧「导入音频」「录一段」→ 一句说明 → 提示（老核心 / 协议不可用 / 配置文件锁定）→ 会话中提示 →
 * 「跟随模型设置」一张 →「预置音色」小标题 + 7 张预置卡 →「我的音色」小标题 + 用户音色（空时一行引导：导入一段或录一段）。
 * 锚点 data-anchor="voices"（深链 ?ns=o5-adapter&field=voice 滚到这里并闪一下）。
 * 走查定位：.cpm-voice-library、按钮 data-action="import-voice" / "record-voice"、提示 .cpm-voice-notice[data-notice]、
 * 会话中提示 .cpm-voice-session-hint、卡片 .cpm-voice-card、分段 .cpm-voice-group[data-group=presets|mine]、我的音色空时 .cpm-voice-mine-empty。
 */
import { AudioOutlined, UploadOutlined } from '@ant-design/icons';
import { Alert, Button, Spin } from 'antd';
import type { Messages } from '../../../../i18n/messages';
import { VoiceCard } from './VoiceCard';
import type { VoiceCardModel, VoiceSectionModel } from './voiceLibraryModel';
import './voices.css';

export interface VoiceLibraryViewProps {
  model: VoiceSectionModel;
  /** 不出标题（只留按钮）。 */
  hideTitle?: boolean;
  words: Messages['voices'];
  common: Messages['common'];
  /** 列表还在加载（卡片区转圈；「跟随模型设置」照常出）。 */
  loading?: boolean;
  /** 列表加载失败的原因（卡片区一条错误提示）。 */
  loadError?: string;
  /** 正在播的卡（key）。 */
  playingKey?: string | null;
  /** 正在写的卡（key）。 */
  busyKey?: string;
  onImport(): void;
  onRecord(): void;
  onPreview(card: VoiceCardModel): void;
  onSelect(card: VoiceCardModel): void;
  onRename(card: VoiceCardModel, name: string): void;
  onDelete(card: VoiceCardModel): void;
  /** semantic-v5 端点只用 ref_audio_lang，不提供参考音频导入 / 录制。 */
  showAudioActions?: boolean;
}

export function VoiceLibraryView({ model, hideTitle = false, words, common, loading = false, loadError, playingKey = null, busyKey, onImport, onRecord, onPreview, onSelect, onRename, onDelete, showAudioActions = true }: VoiceLibraryViewProps) {
  const t = words.section;
  const renderCard = (card: VoiceCardModel) => (
    <VoiceCard
      key={card.key}
      card={card}
      words={words}
      common={common}
      playing={playingKey === card.key}
      {...(model.selectBlocked !== undefined ? { selectBlocked: model.selectBlocked } : {})}
      busy={busyKey === card.key}
      onPreview={onPreview}
      onSelect={onSelect}
      onRename={onRename}
      onDelete={onDelete}
    />
  );
  return (
    <section className="cpm-model-section cpm-voice-library" data-role="voices" data-anchor="voices">
      <header className="cpm-model-section-head">
        {!hideTitle && <h3 className="cpm-model-section-title">{t.title}</h3>}
        {showAudioActions && (
          <span className="cpm-model-section-actions">
            <Button size="small" icon={<UploadOutlined />} data-action="import-voice" onClick={onImport}>
              {t.importAction}
            </Button>
            <Button size="small" icon={<AudioOutlined />} data-action="record-voice" onClick={onRecord}>
              {t.recordAction}
            </Button>
          </span>
        )}
      </header>
      <div className="cpm-model-note cpm-voice-intro">{t.intro}</div>
      {model.notices.map((notice) => (
        <Alert
          key={notice.key}
          className="cpm-voice-notice"
          data-notice={notice.key}
          type={notice.type}
          showIcon
          message={notice.message}
          {...(notice.lines !== undefined ? { description: notice.lines.map((line) => <div key={line}>{line}</div>) } : {})}
        />
      ))}
      {model.sessionHint !== undefined && <Alert className="cpm-voice-session-hint" type="warning" showIcon message={model.sessionHint} />}
      <div className="cpm-voice-cards">
        {model.showFollow !== false && renderCard(model.follow)}
        {loadError !== undefined ? (
          <Alert className="cpm-voice-load-error" type="error" showIcon message={t.loadFailed(loadError)} />
        ) : loading ? (
          <Spin size="small" style={{ display: 'block', margin: '12px auto' }} />
        ) : (
          <>
            {model.presets.length > 0 && (
              <div className="cpm-voice-cards cpm-voice-group" data-group="presets">
                <h4 className="cpm-voice-group-title">{t.presetsTitle}</h4>
                {model.presets.map(renderCard)}
              </div>
            )}
            {model.showMine !== false && (
              <div className="cpm-voice-cards cpm-voice-group" data-group="mine">
                <h4 className="cpm-voice-group-title">{t.mineTitle}</h4>
                {model.mine.length > 0 ? model.mine.map(renderCard) : <div className="cpm-model-note cpm-voice-mine-empty">{t.mineEmpty}</div>}
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}
