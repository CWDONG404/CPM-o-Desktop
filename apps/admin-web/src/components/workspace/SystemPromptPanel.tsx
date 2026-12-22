/**
 * System Prompt 快照折叠面板（工作台；样式沿用既有折叠面板
 * SystemBar：全文 + 字数/~tokens 元信息 + 一键复制）。
 *
 * 数据：/api/v1/config/o5-adapter 的 systemSegments（shell 文本段）拼装。
 * token 为粗估（中文≈1 字 1 token、其余≈4 字符 1 token），标注 ~ 不装精确。
 */
import { Button, Collapse, Typography, message } from 'antd';
import { CopyOutlined } from '@ant-design/icons';
import { useConfig } from '../../hooks/useConfig';
import { estimateTokens } from '../../utils/tokens';
import { FONT_UTILITY, SURFACE_SUBTLE } from '../../theme/tokens';

export function SystemPromptPanel() {
  const { data, error } = useConfig('o5-adapter');
  const raw = data?.fields.find((item) => item.key === 'systemSegments')?.value;
  const segments = Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : [];
  const fullText = segments.join('\n');
  const chars = fullText.length;
  const tokens = estimateTokens(fullText);

  const copy = (): void => {
    void navigator.clipboard
      .writeText(fullText)
      .then(() => message.success('已复制 System Prompt 全文'))
      .catch(() => message.warning('复制失败——浏览器未授权剪贴板'));
  };

  return (
    <Collapse
      size="small"
      items={[
        {
          key: 'system-prompt',
          label: (
            <span>
              System Prompt 快照
              <Typography.Text
                type="secondary"
                style={{ fontSize: 12, fontFamily: FONT_UTILITY, marginLeft: 12 }}
              >
                {segments.length} 段 · {chars} 字 · ~{tokens} tokens
              </Typography.Text>
            </span>
          ),
          extra: (
            <Button
              type="link"
              size="small"
              icon={<CopyOutlined />}
              disabled={fullText === ''}
              onClick={(event) => {
                event.stopPropagation();
                copy();
              }}
            >
              复制全文
            </Button>
          ),
          children:
            error !== null ? (
              <Typography.Text type="secondary">
                配置中心未接入，读不到 system segments——启动 core 后自动恢复。
              </Typography.Text>
            ) : fullText === '' ? (
              <Typography.Text type="secondary">
                system segments 为空——到「语音模型」页填入后此处展示快照。
              </Typography.Text>
            ) : (
              <pre
                style={{
                  margin: 0,
                  padding: 12,
                  background: SURFACE_SUBTLE,
                  borderRadius: 4,
                  fontFamily: FONT_UTILITY,
                  fontSize: 12,
                  whiteSpace: 'pre-wrap',
                  maxHeight: 360,
                  overflow: 'auto',
                }}
              >
                {fullText}
              </pre>
            ),
        },
      ]}
    />
  );
}
