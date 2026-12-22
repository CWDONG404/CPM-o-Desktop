/**
 * 链路拓扑页（全站签名页）：以 architecture 数据流为底的实时 SVG 拓扑。
 *
 * 设计留痕（UI 规范 §8）：
 * - 主题=链路即架构：每个模块此刻在不在岗、走的哪个档；受众=CPM-o Desktop
 *   开发者/消融演练者；唯一任务=「看一眼知道链路哪里断了/降了，点进去能修」。
 * - 签名元素=拓扑图本身（视觉重点唯一，其余全部收进能力卡抽屉）。
 * - 演练模式（消融说明 §五）：开关打开后，能力卡内一键停用/启用模块
 *   （写 config enabled，热生效）；主水路模块属危险项，二次确认加重文案。
 * - 否决方向：常驻显示全部边标签（21 节点 22 边全标满屏是噪音，
 *   流量微标只挂主水路两处，其余标签淡化）。
 *
 * 数据：GET /api/v1/topology + /ws 'topology.update'（curl 已核实契约）。
 * 演练启停写 <ns>.enabled；该键由配置文件提供时（配置文件 > 设置页）按钮置灰并提示改文件（服务端 400 拒写）。
 */
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { PauseCircleOutlined, PlayCircleOutlined, RightOutlined } from '@ant-design/icons';
import { Alert, Button, Descriptions, Drawer, Popconfirm, Space, Switch, Tag, Tooltip, Typography, message } from 'antd';
import { Link, useSearchParams } from 'react-router-dom';
import { fetchConfigNamespace, updateConfigNamespace } from '../../api/admin';
import { fileLockHint } from '../../components/ConfigForm';
import type { TopologyNode, TopologyNodeStatus } from '../../types/api';
import { NODE_STATUS_META, TopologyBlueprintLegend, TopologyDiagram } from '../../components/topology/TopologyDiagram';
import { PageHeader } from '../../components/PageHeader';
import { SectionCard } from '../../components/SectionCard';
import { LoadError, PageLoading } from '../../components/LoadState';
import { useTopology } from '../../hooks/useTopology';
import { ACCENT_HOVER, ACCENT_SOFT_BG, FONT_UTILITY } from '../../theme/tokens';

// ─── 模块 → 配置面/演练能力映射（registry 实测：仅列出带 enabled 字段的 namespace） ─

interface NodeConfigMeta {
  /** 配置中心 namespace（能力卡「直达配置」链接 /settings?ns=）。 */
  namespace?: string;
  /** 演练模式可一键停用（registry 有 enabled 字段）。 */
  canToggle: boolean;
  /** 主水路/闸类危险项：停用要加重确认文案。 */
  danger?: boolean;
}

const NODE_CONFIG: Record<string, NodeConfigMeta> = {
  interaction: { namespace: 'interaction', canToggle: true, danger: true },
  fork: { namespace: 'fork', canToggle: true, danger: true },
  'o5-adapter': { namespace: 'o5-adapter', canToggle: true, danger: true },
  brain: { namespace: 'brain', canToggle: true, danger: true },
  'rule-gate': { namespace: 'rule-gate', canToggle: true, danger: true },
  perception: { namespace: 'perception', canToggle: true },
  executor: { namespace: 'executor', canToggle: false },
  'agent-runner': { namespace: 'agent-runner', canToggle: true },
  memory: { namespace: 'memory', canToggle: true },
  search: { namespace: 'search', canToggle: true },
  tools: { namespace: 'tools', canToggle: true },
  metrics: { namespace: 'metrics', canToggle: true },
  'wire-ledger': { namespace: 'wire-ledger', canToggle: true },
  developer: { namespace: 'developer', canToggle: true },
};

/**
 * 能力卡「状态」Tag：降级 / 故障 / 空闲 / 停用用 antd 预置色；「在岗」用强调色浅底 + 深一档强调色字（随配色，与任务页「当前会话」同款）。
 * 别用 volcano：它与陶土强调色几乎同色，别的配色下像漏了陶土；暗色算法下更近（ΔE2000 ≈ 4.8）。
 */
const STATUS_TAG_COLOR: Record<Exclude<TopologyNodeStatus, 'active'>, string> = {
  idle: 'default',
  degraded: 'orange',
  disabled: 'default',
  error: 'red',
};
const ACTIVE_TAG_STYLE = { color: ACCENT_HOVER, background: ACCENT_SOFT_BG, borderColor: 'transparent' } as const;

/** 能力卡抽屉：档位/降级原因/since/直达配置 + 演练启停。 */
function CapabilityCard({
  node,
  drillMode,
  onClose,
}: {
  node: TopologyNode;
  drillMode: boolean;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const meta = NODE_CONFIG[node.moduleId];
  const statusMeta = NODE_STATUS_META[node.status];
  // 与 useConfig 同 queryKey（共享缓存）；仅演练可启停的模块才拉
  const namespace = meta?.canToggle === true ? meta.namespace : undefined;
  const configQuery = useQuery({
    queryKey: ['config', namespace ?? ''],
    queryFn: () => fetchConfigNamespace(namespace ?? ''),
    enabled: drillMode && namespace !== undefined,
    retry: false,
  });
  const enabledFileHint = fileLockHint(configQuery.data, ['enabled']);

  const toggleMutation = useMutation({
    mutationFn: (enabled: boolean) => updateConfigNamespace(meta?.namespace ?? '', { enabled }),
    onSuccess: (_result, enabled) => {
      message.success(enabled ? `已启用 ${node.label}` : `已停用 ${node.label}（配置热生效）`);
      void queryClient.invalidateQueries({ queryKey: ['topology'] });
      void queryClient.invalidateQueries({ queryKey: ['config'] });
    },
    onError: (error) => message.error(`操作失败：${error instanceof Error ? error.message : String(error)}`),
  });

  const disabled = node.status === 'disabled';
  const configLink = meta?.namespace !== undefined ? `/settings?ns=${meta.namespace}` : undefined;

  return (
    <Drawer title={node.label} width={420} open onClose={onClose}>
      <Space direction="vertical" size={16} style={{ width: '100%' }}>
        <Descriptions column={1} size="small" bordered>
          <Descriptions.Item label="状态">
            {node.status === 'active' ? <Tag style={ACTIVE_TAG_STYLE}>{statusMeta.label}</Tag> : <Tag color={STATUS_TAG_COLOR[node.status]}>{statusMeta.label}</Tag>}
          </Descriptions.Item>
          <Descriptions.Item label="内部标识">
            <Tooltip title={`界面显示名「${node.label}」对应内部模块 ${node.moduleId}${meta?.namespace !== undefined ? `，配置 namespace ${meta.namespace}` : ''}`}>
              <code style={{ fontFamily: FONT_UTILITY, fontSize: 12 }}>
                {node.moduleId}
                {meta?.namespace !== undefined && meta.namespace !== node.moduleId ? ` · ns:${meta.namespace}` : ''}
              </code>
            </Tooltip>
          </Descriptions.Item>
          {node.mode !== undefined && (
            <Descriptions.Item label="当前档位">
              <code style={{ fontFamily: FONT_UTILITY, fontSize: 12 }}>{node.mode}</code>
            </Descriptions.Item>
          )}
          <Descriptions.Item label="现状说明">{node.detail}</Descriptions.Item>
          <Descriptions.Item label="此状态起始时间">
            <span style={{ fontFamily: FONT_UTILITY, fontSize: 12 }}>{new Date(node.since).toLocaleString()}</span>
          </Descriptions.Item>
        </Descriptions>

        {configLink !== undefined && (
          <Link to={configLink} onClick={onClose}>
            <Button icon={<RightOutlined />}>去配置页调整</Button>
          </Link>
        )}

        {drillMode &&
          (meta?.canToggle === true ? (
            <SectionCard title="演练操作" hint="写 enabled 配置，热生效">
              {enabledFileHint !== undefined ? (
                <>
                  <Tooltip title={enabledFileHint}>
                    <Button icon={disabled ? <PlayCircleOutlined /> : <PauseCircleOutlined />} disabled>
                      {disabled ? '恢复启用' : '停用（演练）'}
                    </Button>
                  </Tooltip>
                  <Typography.Text type="secondary" style={{ display: 'block', fontSize: 12, marginTop: 6 }}>
                    {enabledFileHint}
                  </Typography.Text>
                </>
              ) : disabled ? (
                <Button
                  type="primary"
                  icon={<PlayCircleOutlined />}
                  loading={toggleMutation.isPending}
                  onClick={() => toggleMutation.mutate(true)}
                >
                  恢复启用
                </Button>
              ) : (
                <Popconfirm
                  title={`停用 ${node.label}？`}
                  description={
                    meta.danger === true
                      ? '这是主链路模块：停用后相关链路立即断供（演练用），确认要继续吗？'
                      : '停用后该能力返回降级说明，随时可在此恢复。'
                  }
                  okText="停用"
                  okButtonProps={{ danger: true }}
                  onConfirm={() => toggleMutation.mutate(false)}
                >
                  <Button danger icon={<PauseCircleOutlined />} loading={toggleMutation.isPending}>
                    停用（演练）
                  </Button>
                </Popconfirm>
              )}
            </SectionCard>
          ) : (
            <Alert type="info" showIcon message="该模块不支持一键停用" description="它没有注册 enabled 开关（或是全系统硬依赖），只能在配置页调档。" />
          ))}
      </Space>
    </Drawer>
  );
}

// ─── 页面 ────────────────────────────────────────────────────

export default function TopologyPage() {
  const topology = useTopology();
  const [drillMode, setDrillMode] = useState(false);
  const [selected, setSelected] = useState<TopologyNode | null>(null);
  // 互链入口（消息总线页节点徽标 → /settings?page=topology&node=<moduleId>）：进页即选中并高亮该模块
  const [searchParams, setSearchParams] = useSearchParams();
  const linkedModuleId = searchParams.get('node');
  const nodes = topology.data?.nodes;
  useEffect(() => {
    if (linkedModuleId === null || nodes === undefined) return;
    const target = nodes.find((node) => node.moduleId === linkedModuleId);
    if (target !== undefined) setSelected(target);
    // 消费即清参：避免关掉能力卡后刷新又弹回。必须用函数式更新只删 node——本页嵌在设置页里，
    // 同一 URL 上还有 page=topology，整体覆盖会把设置页踢回第一个分组
    setSearchParams((params) => {
      params.delete('node');
      return params;
    }, { replace: true });
  }, [linkedModuleId, nodes, setSearchParams]);

  if (topology.isLoading) return <PageLoading />;
  if (topology.error) {
    return (
      <LoadError
        title="链路拓扑"
        hint="拓扑数据来自 core topology 插件——请确认 admin-server 已随 @cpmo/core 启动，稍后重试。"
        error={topology.error}
        onRetry={() => void topology.refetch()}
      />
    );
  }
  const snapshot = topology.data;
  if (!snapshot) return null;

  // 抽屉里的节点跟随快照实时刷新（停用后状态立即翻灰）
  const selectedLive = selected !== null ? (snapshot.nodes.find((n) => n.moduleId === selected.moduleId) ?? selected) : null;

  return (
    <div>
      <PageHeader
        title="链路拓扑"
        description="音频输入 → 输入过滤 → 数据分发 → 语音模型/任务模型 → 命令执行/八中心，观测走旁路；点节点看能力卡"
        extra={
          <Space size={8}>
            <Typography.Text type="secondary" style={{ fontSize: 13 }}>
              演练模式
            </Typography.Text>
            <Switch
              checked={drillMode}
              aria-label="演练模式开关：开启后可在能力卡里一键停用/启用模块"
              onChange={setDrillMode}
            />
          </Space>
        }
      />
      {drillMode && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 16 }}
          message="演练模式已开启"
          description="点节点可在能力卡里停用/启用模块（写 enabled 配置，热生效）。主链路模块会二次确认。"
        />
      )}
      <SectionCard
        hint={`快照 ${new Date(snapshot.generatedAt).toLocaleTimeString()} · 状态变化经 WS 实时推送`}
      >
        <TopologyDiagram
          snapshot={snapshot}
          onNodeClick={setSelected}
          selectedModuleId={selectedLive?.moduleId}
        />
        <TopologyBlueprintLegend />
      </SectionCard>
      {selectedLive !== null && (
        <CapabilityCard node={selectedLive} drillMode={drillMode} onClose={() => setSelected(null)} />
      )}
    </div>
  );
}
