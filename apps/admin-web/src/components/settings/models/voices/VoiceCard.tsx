/**
 * 音色卡片（设置 › 音色 的一行；纯 props）：名字（预置默认音色带「默认」小标签）+ 说明行（性别 · 语种 / 来源 · 时长）
 * [+ 预置音色的来源与许可小字，有链接就是外链（desktop/bridge.openExternalUrl：桌面壳交系统浏览器）] —— 试听 · 选用 / 使用中 · 改名 · 删除
 * （改名 / 删除只有我的音色才有）。
 * 走查定位：.cpm-voice-card[data-voice=<id|follow>][data-kind=follow|preset|builtin|user][data-in-use]；按钮 data-action = preview / select / rename / delete；
 * 「默认」小标签 .cpm-voice-default-tag；来源行 .cpm-voice-card-credit。
 * 改名就地展开一个输入框（回车保存、Esc 取消）；删除走 Popconfirm 二次确认；禁用的按钮外包 span 挂悬停说明（禁用按钮不发鼠标事件）。
 */
import { useState, type ReactNode } from 'react';
import { CheckOutlined, DeleteOutlined, EditOutlined, PauseCircleOutlined, PlayCircleOutlined } from '@ant-design/icons';
import { Button, Input, Popconfirm, Tag, Tooltip } from 'antd';
import { openExternalUrl } from '../../../../desktop/bridge';
import type { Messages } from '../../../../i18n/messages';
import { VOICE_NAME_MAX, voiceNameValid } from '../../../../utils/voiceLibrary';
import type { VoiceCardModel } from './voiceLibraryModel';

export interface VoiceCardProps {
  card: VoiceCardModel;
  words: Messages['voices'];
  common: Messages['common'];
  playing: boolean;
  /** 选用被挡住的原因（协议 / 锁定 / 老核心）。 */
  selectBlocked?: string;
  /** 这张卡正在写（选用 / 改名 / 删除）。 */
  busy?: boolean;
  onPreview(card: VoiceCardModel): void;
  onSelect(card: VoiceCardModel): void;
  onRename(card: VoiceCardModel, name: string): void;
  onDelete(card: VoiceCardModel): void;
}

/** 禁用按钮的悬停说明（没有原因就原样返回按钮）。 */
function withHint(reason: string | undefined, node: ReactNode): ReactNode {
  if (reason === undefined) return node;
  return (
    <Tooltip title={reason}>
      <span style={{ display: 'inline-flex' }}>{node}</span>
    </Tooltip>
  );
}

export function VoiceCard({ card, words, common, playing, selectBlocked, busy = false, onPreview, onSelect, onRename, onDelete }: VoiceCardProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const t = words.card;
  const renaming = draft !== null;
  const draftValid = draft !== null && voiceNameValid(draft);
  const submitRename = (): void => {
    if (draft === null || !draftValid) return;
    const name = draft.trim();
    setDraft(null);
    if (name !== card.name) onRename(card, name);
  };
  const selectButton = card.inUse ? (
    <Button size="small" data-action="select" data-state="in-use" icon={<CheckOutlined />} disabled>
      {t.inUse}
    </Button>
  ) : (
    withHint(
      selectBlocked,
      <Button size="small" type="primary" ghost autoInsertSpace={false} data-action="select" disabled={selectBlocked !== undefined || busy} loading={busy} onClick={() => onSelect(card)}>
        {t.use}
      </Button>,
    )
  );
  return (
    <div className="cpm-voice-card" data-voice={card.key} data-kind={card.kind} data-in-use={card.inUse ? 'true' : 'false'}>
      <div className="cpm-voice-card-main">
        {renaming ? (
          <Input
            size="small"
            className="cpm-voice-rename-input"
            autoFocus
            value={draft}
            maxLength={VOICE_NAME_MAX}
            placeholder={t.renamePlaceholder}
            status={draftValid ? undefined : 'error'}
            onChange={(event) => setDraft(event.target.value)}
            onPressEnter={submitRename}
            onKeyDown={(event) => {
              if (event.key !== 'Escape') return;
              // 只收起改名，不让 Esc 冒到设置弹窗上把整个设置关掉
              event.stopPropagation();
              setDraft(null);
            }}
          />
        ) : (
          <div className="cpm-voice-card-name" title={card.name}>
            {card.name}
            {card.isDefault === true && (
              <Tag className="cpm-voice-default-tag" bordered={false} color="orange">
                {t.defaultTag}
              </Tag>
            )}
          </div>
        )}
        <div className="cpm-voice-card-meta">{card.meta}</div>
        {card.credit !== undefined && (
          <div className="cpm-voice-card-credit" title={card.credit.text}>
            {card.credit.url !== undefined ? (
              <a
                href={card.credit.url}
                target="_blank"
                rel="noreferrer"
                onClick={(event) => {
                  event.preventDefault();
                  void openExternalUrl(card.credit!.url!);
                }}
              >
                {card.credit.text}
              </a>
            ) : (
              card.credit.text
            )}
          </div>
        )}
      </div>
      <div className="cpm-voice-card-actions">
        {renaming ? (
          <>
            <Button size="small" type="primary" data-action="rename-save" disabled={!draftValid} onClick={submitRename}>
              {common.save}
            </Button>
            <Button size="small" data-action="rename-cancel" onClick={() => setDraft(null)}>
              {common.cancel}
            </Button>
          </>
        ) : (
          <>
            {card.canPreview && (
              <Button size="small" type="text" data-action="preview" data-state={playing ? 'playing' : 'idle'} icon={playing ? <PauseCircleOutlined /> : <PlayCircleOutlined />} onClick={() => onPreview(card)}>
                {playing ? t.stop : t.play}
              </Button>
            )}
            {selectButton}
            {card.manageable && (
              <Button size="small" type="text" data-action="rename" icon={<EditOutlined />} aria-label={t.rename} title={t.rename} disabled={busy} onClick={() => setDraft(card.name)} />
            )}
            {card.manageable &&
              (card.deleteBlocked !== undefined ? (
                withHint(card.deleteBlocked, <Button size="small" type="text" danger data-action="delete" icon={<DeleteOutlined />} aria-label={t.delete} disabled />)
              ) : (
                <Popconfirm title={t.deleteConfirm(card.name)} okText={t.delete} okButtonProps={{ danger: true }} cancelText={common.cancel} onConfirm={() => onDelete(card)}>
                  <Button size="small" type="text" danger data-action="delete" icon={<DeleteOutlined />} aria-label={t.delete} title={t.delete} disabled={busy} />
                </Popconfirm>
              ))}
          </>
        )}
      </div>
    </div>
  );
}
