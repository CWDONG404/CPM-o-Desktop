/**
 * MCP 工具行：原始工具名（mono，悬停看注册名）+ 描述 +「需授权」徽标 + 右侧固定两个位（先「后台」后「前台直调」）。
 * 点行（开关除外）打开页面主体的工具详情抽屉；名称是按钮，键盘也能打开。
 * 后台位：状态未知且有原因（接口不可用）时显示「—」而不是拿缺省值冒充；加载中显示 loading。
 * 前台直调位：需授权时只禁止「打开」（已在清单里的仍可关掉移出）；清单由配置文件提供时整体置灰。
 */
import { Switch, Tag, Tooltip } from 'antd';
import type { MouseEvent } from 'react';
import { useMessages } from '../../../i18n/messages';
import type { McpToolView } from '../../../types/api';
import { toolAnchor } from '../../settings/capabilityHomes';

export interface McpDirectSlot {
  on: boolean;
  pending: boolean;
  /** 前台直调清单由配置文件提供。 */
  locked: boolean;
  /** 另一条直调写入在途（清单整体替换，先禁用免得后写覆盖先写）。 */
  busy: boolean;
  onChange: (on: boolean) => void;
}

export interface McpToolRowProps {
  tool: McpToolView;
  description: string;
  /** 后台层；undefined = 还不知道。 */
  background: boolean | undefined;
  /** 后台开关不能用的原因。 */
  backgroundBlocked?: string;
  backgroundPending: boolean;
  onBackground: (on: boolean) => void;
  /** 前台直调位；接口不可用时不传（整列隐藏）。 */
  direct?: McpDirectSlot;
  needsAuthorization: boolean;
  flash: boolean;
  onOpen?: () => void;
}

const stop = (event: MouseEvent): void => event.stopPropagation();

export function McpToolRow({
  tool,
  description,
  background,
  backgroundBlocked,
  backgroundPending,
  onBackground,
  direct,
  needsAuthorization,
  flash,
  onOpen,
}: McpToolRowProps) {
  const m = useMessages().mcp.tools;
  const className = ['cpm-mcp-tool-row', onOpen !== undefined ? 'is-clickable' : '', flash ? 'is-flash' : ''].filter(Boolean).join(' ');

  const backgroundSlot =
    background === undefined && backgroundBlocked !== undefined ? (
      <Tooltip title={backgroundBlocked}>
        <span className="cpm-mcp-num" aria-label={m.backgroundAria(tool.name)}>
          —
        </span>
      </Tooltip>
    ) : (
      <Tooltip title={backgroundBlocked ?? m.backgroundTip}>
        <Switch
          size="small"
          checked={background === true}
          loading={backgroundPending || background === undefined}
          disabled={background === undefined || backgroundBlocked !== undefined}
          aria-label={m.backgroundAria(tool.name)}
          data-slot="background"
          onChange={onBackground}
        />
      </Tooltip>
    );

  let directSlot: JSX.Element | null = null;
  if (direct !== undefined) {
    // 已在清单里的需授权工具仍可移出：只拦「打开」
    const blocked = direct.locked ? m.directLocked : needsAuthorization && !direct.on ? m.directBlocked : undefined;
    const warn = needsAuthorization && direct.on ? m.directBlocked : undefined;
    directSlot = (
      <span className="cpm-mcp-slot">
        <Tooltip title={blocked ?? warn ?? m.directTip}>
          <Switch
            size="small"
            checked={direct.on}
            loading={direct.pending}
            disabled={blocked !== undefined || (direct.busy && !direct.pending)}
            aria-label={m.directAria(tool.name)}
            data-slot="direct"
            onChange={direct.onChange}
          />
        </Tooltip>
      </span>
    );
  }

  return (
    <div id={toolAnchor(tool.registeredName)} className={className} data-tool={tool.registeredName} onClick={onOpen}>
      <Tooltip title={m.registeredAs(tool.registeredName)} placement="topLeft">
        {onOpen !== undefined ? (
          <button type="button" className="cpm-mcp-tool-name" aria-label={m.openAria(tool.name)}>
            {tool.name}
          </button>
        ) : (
          <code className="cpm-mcp-tool-name">{tool.name}</code>
        )}
      </Tooltip>
      <span className="cpm-mcp-tool-desc" title={description === '' ? undefined : description}>
        {description}
      </span>
      {needsAuthorization && (
        <Tooltip title={m.needsAuthTip}>
          <Tag bordered={false} style={{ marginInlineEnd: 0, flex: 'none' }}>
            {m.needsAuth}
          </Tag>
        </Tooltip>
      )}
      <span className="cpm-mcp-slots" onClick={stop}>
        <span className="cpm-mcp-slot">{backgroundSlot}</span>
        {directSlot}
      </span>
    </div>
  );
}
