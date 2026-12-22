/**
 * 标题正下方的 Trace ID：小字写出完整 32 位，点字复制到剪贴板。没有 id 时不渲染。
 */
import { message } from 'antd';
import { FONT_UTILITY, TEXT_SECONDARY } from '../theme/tokens';
import { useMessages } from '../i18n/messages';

export function TraceIdLine({ traceId }: { traceId: string | undefined }) {
  const copied = useMessages().chat.header.menu.traceIdCopied;
  const failed = useMessages().chat.header.menu.copyFailed;
  if (traceId === undefined || traceId === '') return null;
  const copy = (): void => {
    void Promise.resolve()
      .then(() => navigator.clipboard.writeText(traceId))
      .then(() => message.success(copied))
      .catch(() => message.warning(failed));
  };
  return (
    <button
      type="button"
      className="cpm-trace-id-line"
      aria-label={traceId}
      title={copied}
      onClick={copy}
      style={{
        display: 'block',
        margin: 0,
        padding: 0,
        border: 0,
        background: 'transparent',
        color: TEXT_SECONDARY,
        fontFamily: FONT_UTILITY,
        fontSize: 11,
        lineHeight: '16px',
        fontWeight: 400,
        letterSpacing: 0,
        textAlign: 'left',
        cursor: 'pointer',
        maxWidth: '100%',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      }}
    >
      {traceId}
    </button>
  );
}
