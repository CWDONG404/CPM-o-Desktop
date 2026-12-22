/**
 * 对话页页头的「⋯」更多（01-07：原先点了没反应）：这次会话的次要操作——
 * 查看会话详情（回放页：完整时间轴、对话回放、保留 / 归档 / 删除都在那里）、导出会话（下载记录包，与回放页「导出」同一个接口）、
 * 复制本代连接的 Trace ID（没有时不出）。
 * 还没有会话（连接中身份未到、从没开过）时按钮不可用并说明。菜单项是纯函数 chatHeaderMoreItems（页面与单测共用）。
 */
import { MoreOutlined } from '@ant-design/icons';
import { Button, Dropdown, Tooltip, message, type MenuProps } from 'antd';
import { useNavigate } from 'react-router-dom';
import { sessionExportUrl } from '../../api/sessions';
import { useMessages, type Messages } from '../../i18n/messages';

type MenuItems = NonNullable<MenuProps['items']>;

export function chatHeaderMoreItems(sessionId: string, words: Messages['chat']['header']['menu'], traceId?: string): MenuItems {
  return [
    { key: 'detail', label: words.detail },
    // 下载走链接（与回放页「导出」按钮同一个接口，浏览器按附件下载、不离开本页）
    { key: 'export', label: <a href={sessionExportUrl(sessionId)}>{words.export}</a> },
    // 本代连接的 trace id；没有握手（还在排队 / mock）时不出
    ...(traceId !== undefined && traceId !== '' ? [{ key: 'copyTraceId', label: words.copyTraceId }] : []),
  ];
}

export function ChatHeaderMore({ sessionId, traceId }: { sessionId: string | undefined; traceId?: string }) {
  const navigate = useNavigate();
  const header = useMessages().chat.header;
  const button = (
    <Button className="cpm-chat-header-more" type="text" size="small" icon={<MoreOutlined />} aria-label={header.more} disabled={sessionId === undefined} />
  );
  if (sessionId === undefined) return <Tooltip title={header.menu.noSession}>{button}</Tooltip>;
  const copyTraceId = (): void => {
    if (traceId === undefined || traceId === '') return;
    // 非安全上下文里 navigator.clipboard 不存在：放进 then 里让同步抛错也走 catch
    void Promise.resolve()
      .then(() => navigator.clipboard.writeText(traceId))
      .then(() => message.success(header.menu.traceIdCopied))
      .catch(() => message.warning(header.menu.copyFailed));
  };
  return (
    <Dropdown
      trigger={['click']}
      placement="bottomRight"
      menu={{
        items: chatHeaderMoreItems(sessionId, header.menu, traceId),
        onClick: ({ key }) => {
          if (key === 'detail') navigate(`/sessions/${encodeURIComponent(sessionId)}`);
          else if (key === 'copyTraceId') copyTraceId();
        },
      }}
    >
      <Tooltip title={header.more}>{button}</Tooltip>
    </Dropdown>
  );
}
