/**
 * 设置 › 系统提示词 › 提示词预览：按 locale（PromptsPane 里选中的语种 tag）拼出下一次会话实际下发的内容——
 * 解析出的语种 / 启用的工具 / 最终拼装提示词 / 实际下发的工具描述（toolDescriptions）/ System Segments / 可替换变量。
 * queryKey 带 locale（挂在 'config' 前缀下：改完提示词保存后自动重取）；提示词、工具描述、变量说明与取值是服务端原文，
 * 面板自己的折叠标签 / 空态走文案包 settings.promptPreview。老服务端没有 promptLanguage / toolDescriptions：那两项不出。
 * 10-14 前它挂在诊断组（锚点 prompt），现在只在系统提示词组。
 */
import { ReloadOutlined } from '@ant-design/icons';
import { Alert, Button, Collapse, Space, Tag, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { fetchForegroundPromptPreview } from '../../api/admin';
import { useMessages } from '../../i18n/messages';
import { BORDER_SUBTLE, FONT_UTILITY, TEXT_SECONDARY } from '../../theme/tokens';
import type { ForegroundPromptPreview } from '../../types/api';
import { promptPreviewQueryKey } from '../../utils/promptLanguages';

const mono = { fontFamily: FONT_UTILITY, fontSize: 12 } as const;
const pre = { whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0, fontFamily: FONT_UTILITY, fontSize: 11.5 } as const;

/** 老服务端的预览没有这两项（字段缺失而不是空）。 */
type PreviewPayload = Omit<ForegroundPromptPreview, 'promptLanguage' | 'toolDescriptions'> & Partial<Pick<ForegroundPromptPreview, 'promptLanguage' | 'toolDescriptions'>>;

export function PromptPreviewPanel({ locale }: { locale: string }) {
  const m = useMessages();
  const t = m.settings.promptPreview;
  const preview = useQuery({
    queryKey: promptPreviewQueryKey(locale),
    queryFn: (): Promise<PreviewPayload> => fetchForegroundPromptPreview(locale),
    staleTime: 0,
  });
  if (preview.error != null) {
    return <Alert type="info" showIcon message={t.notAvailable} description={t.needsNewer} />;
  }
  const data = preview.data;
  const language = data?.promptLanguage;
  const tools = data?.toolDescriptions;
  return (
    <div className="cpm-settings-prompt-preview" data-locale={locale} style={{ borderTop: `1px solid ${BORDER_SUBTLE}`, paddingTop: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
        <span className="cpm-settings-prompt-preview-language" style={{ fontSize: 12.5, color: TEXT_SECONDARY, minWidth: 0 }}>
          {data === undefined ? '' : language !== undefined ? t.language(language.label, language.locale) : t.languageUnknown}
        </span>
        <span style={{ flex: 1 }} />
        <Button size="small" icon={<ReloadOutlined />} loading={preview.isFetching} onClick={() => void preview.refetch()}>
          {m.common.refresh}
        </Button>
      </div>
      {data !== undefined && (
        <>
          <Space size={[6, 6]} wrap style={{ marginBottom: 10 }}>
            {data.enabledTools.map((name) => (
              <Tag key={name} color="green">
                {name}
              </Tag>
            ))}
          </Space>
          <Collapse
            size="small"
            items={[
              { key: 'final', label: t.finalPrompt, children: <pre style={pre}>{data.finalTaskPrompt}</pre> },
              ...(tools !== undefined
                ? [
                    {
                      key: 'tools',
                      label: t.toolDescriptions(tools.length),
                      children:
                        tools.length === 0 ? (
                          <span>{m.common.none}</span>
                        ) : (
                          <div className="cpm-settings-prompt-tools" style={{ display: 'grid', gridTemplateColumns: 'minmax(120px, auto) 1fr', gap: '7px 12px', fontSize: 12 }}>
                            {tools.map((tool) => (
                              <div key={tool.name} style={{ display: 'contents' }}>
                                <code style={mono}>{tool.name}</code>
                                <span style={{ minWidth: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{tool.description}</span>
                              </div>
                            ))}
                          </div>
                        ),
                    },
                  ]
                : []),
              { key: 'segments', label: t.segments(data.systemSegments.length), children: <pre style={pre}>{data.systemSegments.join('\n\n') || m.common.none}</pre> },
              {
                key: 'variables',
                label: t.variables(data.variables.length),
                children: (
                  <div style={{ display: 'grid', gridTemplateColumns: 'minmax(150px, auto) 1fr', gap: '7px 12px', fontSize: 12 }}>
                    {data.variables.map((variable) => (
                      <div key={variable.name} style={{ display: 'contents' }}>
                        <code style={mono}>{variable.placeholder}</code>
                        <span style={{ minWidth: 0 }}>
                          {variable.description} · <Typography.Text type="secondary" copyable>{variable.value}</Typography.Text>
                        </span>
                      </div>
                    ))}
                  </div>
                ),
              },
            ]}
          />
        </>
      )}
    </div>
  );
}
