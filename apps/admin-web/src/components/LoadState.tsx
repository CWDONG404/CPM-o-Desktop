/**
 * 加载/失败态共享组件（UI 规范 §5.3/§7.4：错误态指路不抒情，四态齐全）。
 *
 * - PageLoading：页面级加载占位（统一 80px 顶距，替代各页手写 Spin）。
 * - LoadError：加载失败=指路化文案（说清什么坏了、怎么修）+ 重试按钮；
 *   原始报错折叠为小字详情，禁止裸露 "Error: HTTP 500" 当正文。
 */
import { ReloadOutlined } from '@ant-design/icons';
import { Alert, Button, Spin, Typography } from 'antd';
import { useMessages } from '../i18n/messages';

export function PageLoading() {
  return <Spin style={{ display: 'block', margin: '80px auto' }} />;
}

export interface LoadErrorProps {
  /** 坏掉的东西（"规则列表"、"监控数据"…）。 */
  title: string;
  /** 修复指路（缺省给通用指引）。 */
  hint?: string;
  /** 原始错误（折叠为小字详情，供开发定位）。 */
  error?: unknown;
  onRetry?: () => void;
}

export function LoadError({ title, hint, error, onRetry }: LoadErrorProps) {
  const m = useMessages();
  return (
    <Alert
      type="error"
      showIcon
      message={m.common.loadFailed(title)}
      description={
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, alignItems: 'flex-start' }}>
          <span>{hint ?? m.shell.loadState.defaultHint}</span>
          {error !== undefined && error !== null && (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {m.shell.loadState.detail(error instanceof Error ? error.message : String(error))}
            </Typography.Text>
          )}
          {onRetry !== undefined && (
            <Button size="small" icon={<ReloadOutlined />} onClick={onRetry}>
              {m.common.retry}
            </Button>
          )}
        </div>
      }
    />
  );
}
