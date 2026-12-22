/**
 * 「前台工具」tab（设计 cap-design.md §2.1）：最上面是浏览器伴读卡片（readingCompanion/ReadingCompanionCard：「启用浏览器伴读」一个开关、
 * 连接状态、导出扩展、装扩展三步、后台三项可选开关；与设置 › 浏览器伴读是同一块，12-04 从 page_read 行下面挪上来——用户找不到），
 * 下面是工具目录：GET /tools/foreground 按来源分三组（空组不出）——
 * - 内建：主开关 = o5-adapter 原生键；三层前台层被单独关掉时警示「前台层已关」+ 恢复；关联开关作为行下次级行；
 * - 热注册 · 投影到前台：主开关 = 三层前台层；
 * - 前台直调：主开关 = 是否在直调清单里（关 = 移出）；needsAuthorization 时红色警示（直调不经授权卡，建议移出）；
 *   直调接口不可用（旧服务端）时只读。
 */
import { Alert, Empty, Skeleton, Switch, Tag, Tooltip, message } from 'antd';
import { useMemo, useState } from 'react';
import type { ForegroundToolInfo } from '../../types/api';
import { useForegroundDirect } from '../../hooks/useForegroundDirect';
import { useMessages } from '../../i18n/messages';
import { SectionCard } from '../SectionCard';
import { NativeToolSwitch } from '../tools/NativeToolSwitch';
import { ExtraSwitchRows } from '../tools/ForegroundExtraSwitches';
import { ReadingCompanionCard } from './readingCompanion/ReadingCompanionPanel';
import { LayerOffTag, LayerSwitch } from './RowControls';
import { ToolGroup, ToolRow } from './ToolRow';
import { groupForegroundTools } from './toolGroups';
import { foregroundMainSwitch, layerOverridden } from './toolSwitchRules';
import { errorText, useCapabilityLocks, useForegroundToolsQuery } from './useCapabilityData';
import { useLayerControls, type LayerControls } from './useLayerControls';

type DirectState = ReturnType<typeof useForegroundDirect>;

function DirectSwitch({ tool, direct, lockHint }: { tool: ForegroundToolInfo; direct: DirectState; lockHint?: string }) {
  const m = useMessages();
  const t = m.capabilities;
  const [saving, setSaving] = useState(false);
  const readOnlyHint = lockHint ?? (direct.available ? undefined : t.foreground.directReadOnly);
  const remove = async (): Promise<void> => {
    setSaving(true);
    try {
      await direct.toggle(tool.name, false);
      void message.success(t.toast.directRemoved(tool.name));
    } catch (error) {
      void message.error(t.toast.saveFailed(errorText(error)));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Tooltip title={readOnlyHint ?? t.row.switchHint.direct}>
      <Switch
        size="small"
        checked={direct.available ? direct.tools.has(tool.name) : true}
        disabled={readOnlyHint !== undefined}
        loading={saving}
        aria-label={t.row.switchAria.direct(tool.name)}
        data-direct-switch={tool.name}
        onChange={(on) => {
          if (!on) void remove();
        }}
      />
    </Tooltip>
  );
}

function DirectSourceTag({ tool }: { tool: ForegroundToolInfo }) {
  const t = useMessages().capabilities.drawer.source;
  if (tool.brainSource === 'mcp') return <Tag>{t.mcp(tool.mcpServer ?? '?')}</Tag>;
  if (tool.brainSource === 'dynamic') return <Tag>{t.dynamic}</Tag>;
  return tool.brainSource === 'builtin' ? <Tag>{t.builtin}</Tag> : null;
}

interface RowProps {
  tool: ForegroundToolInfo;
  controls: LayerControls;
  direct: DirectState;
  directLock?: string;
  onOpen: (name: string) => void;
}

function ForegroundRow({ tool, controls, direct, directLock, onOpen }: RowProps) {
  const t = useMessages().capabilities.row;
  const main = foregroundMainSwitch(tool);
  const overridden = layerOverridden(main, controls.entry(tool.name), tool);
  const control =
    main.kind === 'native' ? (
      <NativeToolSwitch namespace={main.namespace} fieldKey={main.key} label={tool.name} hint={t.switchHint.nativeForeground} />
    ) : main.kind === 'layer' ? (
      <LayerSwitch name={tool.name} layer="frontend" controls={controls} />
    ) : (
      <DirectSwitch tool={tool} direct={direct} lockHint={directLock} />
    );
  const meta = (
    <>
      {tool.source === 'direct' && <DirectSourceTag tool={tool} />}
      {tool.source === 'direct' && tool.needsAuthorization === true && (
        <Tooltip title={t.directNeedsAuthHint}>
          <Tag color="red" data-warn="direct-needs-auth">
            {t.directNeedsAuth}
          </Tag>
        </Tooltip>
      )}
      {overridden && <LayerOffTag name={tool.name} layer="frontend" controls={controls} />}
    </>
  );
  return (
    <ToolRow name={tool.name} description={tool.description} meta={meta} control={control} onOpen={onOpen}>
      {tool.source === 'builtin' && <ExtraSwitchRows tool={tool.name} />}
    </ToolRow>
  );
}

export function ForegroundTab({ onOpenTool }: { onOpenTool: (name: string) => void }) {
  return (
    <>
      <ReadingCompanionCard />
      <ForegroundToolList onOpenTool={onOpenTool} />
    </>
  );
}

function ForegroundToolList({ onOpenTool }: { onOpenTool: (name: string) => void }) {
  const t = useMessages().capabilities;
  const query = useForegroundToolsQuery();
  const direct = useForegroundDirect();
  const locks = useCapabilityLocks(direct.fileLocked);
  const tools = useMemo(() => query.data ?? [], [query.data]);
  const names = useMemo(() => tools.map((tool) => tool.name), [tools]);
  // 热注册工具（含被选进直调清单的热注册工具）前台层缺省关：三层开关还没取到时按这个口径兜底
  const dynamicNames = useMemo(() => new Set(tools.filter((tool) => tool.source === 'dynamic' || tool.brainSource === 'dynamic').map((tool) => tool.name)), [tools]);
  const controls = useLayerControls(names, dynamicNames, locks.switches);

  if (query.error != null) return <Alert type="info" showIcon message={t.foreground.loadErrorTitle} description={t.foreground.loadErrorDescription} />;
  if (query.isLoading) return <Skeleton active paragraph={{ rows: 6 }} />;
  if (tools.length === 0) return <Empty description={t.foreground.empty} />;
  const groups = groupForegroundTools(tools);
  const titles = { builtin: t.groups.builtin, dynamic: t.groups.dynamicForeground, direct: t.groups.direct };
  const hints = { builtin: t.groups.builtinHint, dynamic: t.groups.dynamicForegroundHint, direct: t.groups.directHint };
  return (
    <SectionCard bodyStyle={{ padding: '10px 6px' }}>
      <p className="cap-pane-hint">{t.foreground.hint}</p>
      {!direct.available && groups.some((group) => group.key === 'direct') && (
        <Alert type="info" showIcon message={t.foreground.directReadOnly} style={{ margin: '0 10px 12px' }} />
      )}
      {groups.map((group) => (
        <ToolGroup key={group.key} id={`group-${group.key}`} title={titles[group.key]} hint={hints[group.key]} count={group.tools.length}>
          {group.tools.map((tool) => (
            <ForegroundRow key={tool.name} tool={tool} controls={controls} direct={direct} directLock={locks.direct} onOpen={onOpenTool} />
          ))}
        </ToolGroup>
      ))}
    </SectionCard>
  );
}
