/**
 * 工具详情抽屉 ·「运行信息」（开发者向，默认展开）：可用性详情 + 去配置、按需装载、定义字符数、需授权、所属 MCP 服务（可跳 MCP tab）、参数 schema（JSON 折叠）。
 * 数据只取接口给的：BrainToolInfo（可用性 / deferred / definitionChars / needsAuthorization / mcpServer / parameters）与
 * ForegroundToolInfo.parameters——参数 schema 对所有工具都显示：前台工具取前台目录的，其余取 BrainToolInfo 的（toolSchemaOf）；
 * 接口没给的项写「未知」/「接口没有提供」，不编造。
 */
import { Button, Collapse, Descriptions, Typography } from 'antd';
import type { BrainToolInfo, ForegroundToolInfo } from '../../types/api';
import { useMessages } from '../../i18n/messages';
import type { ToolSchemaView } from './capabilityModel';
import { AvailabilityMark } from './RowControls';

export interface ToolRuntimeSectionProps {
  foreground?: ForegroundToolInfo;
  brain?: BrainToolInfo;
  /** 要展示的参数 schema（ToolDetail 按打开它的 tab 用 toolSchemaOf 选好；undefined = 接口没给）。 */
  schema?: ToolSchemaView;
  onGoMcp: () => void;
}

export function ToolRuntimeSection({ foreground, brain, schema, onGoMcp }: ToolRuntimeSectionProps) {
  const t = useMessages().capabilities.drawer;
  const yesNo = (value: boolean | undefined): string => (value === undefined ? t.unknown : value ? t.yes : t.no);
  const items = [
    ...(brain !== undefined
      ? [
          {
            key: 'availability',
            label: t.availability,
            children: (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <AvailabilityMark availability={brain.availability} />
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {brain.availability.detail}
                </Typography.Text>
              </span>
            ),
          },
          { key: 'deferred', label: t.deferred, children: brain.deferred === true ? t.deferredYes : t.deferredNo },
          {
            key: 'chars',
            label: t.definitionChars,
            children: <span style={{ fontVariantNumeric: 'tabular-nums' }}>{brain.definitionChars !== undefined ? brain.definitionChars.toLocaleString() : t.unknown}</span>,
          },
          { key: 'auth', label: t.needsAuth, children: yesNo(brain.needsAuthorization) },
        ]
      : foreground?.needsAuthorization !== undefined
        ? [{ key: 'auth', label: t.needsAuth, children: yesNo(foreground.needsAuthorization) }]
        : []),
    ...(brain?.mcpServer !== undefined
      ? [
          {
            key: 'mcp',
            label: t.mcpServer,
            children: (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <code className="cap-mono">{brain.mcpServer}</code>
                {brain.mcpTool !== undefined && <code className="cap-mono">· {brain.mcpTool}</code>}
                <Button type="link" size="small" style={{ padding: 0 }} onClick={onGoMcp}>
                  {t.openMcp}
                </Button>
              </span>
            ),
          },
        ]
      : []),
  ];
  return (
    <section className="cap-drawer-section" data-section="runtime">
      <div className="cap-drawer-head">
        <span className="cap-drawer-title">{t.runtime}</span>
      </div>
      {items.length > 0 && <Descriptions size="small" column={1} items={items} />}
      {schema !== undefined ? (
        <Collapse
          ghost
          size="small"
          data-schema-from={schema.from}
          items={[
            {
              key: 'schema',
              label: t.schema,
              children: (
                <pre className="cap-mono cap-drawer-pre" data-role="schema">
                  {JSON.stringify(schema.parameters, null, 2)}
                </pre>
              ),
            },
          ]}
        />
      ) : (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {t.schemaUnavailable}
        </Typography.Text>
      )}
    </section>
  );
}
