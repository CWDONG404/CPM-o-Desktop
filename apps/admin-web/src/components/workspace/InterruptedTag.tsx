/**
 * 「已打断」小标签：被打断的助手口播回合（会话活动流气泡 / 会话舱最近转写共用；文案走 i18n chat.transcript）。
 * 打断后该回合的残留音频与文字已丢弃（store/interruptGate.ts），气泡里只剩打断前已到的部分。
 */
import { Tag, Tooltip } from 'antd';
import { useMessages } from '../../i18n/messages';
import { TEXT_SECONDARY } from '../../theme/tokens';

export function InterruptedTag() {
  const words = useMessages().chat.transcript;
  return (
    <Tooltip title={words.interruptedHint}>
      <Tag className="cpm-interrupted-tag" style={{ fontSize: 10, lineHeight: '16px', marginInlineEnd: 0, color: TEXT_SECONDARY }}>
        {words.interrupted}
      </Tag>
    </Tooltip>
  );
}
