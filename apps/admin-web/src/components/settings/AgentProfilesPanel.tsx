/**
 * 能力页 › 子智能体：档位卡（内置六个 CLI + 自定义档位）。
 * 每行 = 档位名与标签 / 本机检测（是否安装 + 版本，GET /agents 带超时探测、缓存 60s）/ 按能力判定的实际运行模式 /
 * 提问与审批能否透传 / 启用开关。六个内置 CLI 默认都走 ACP：
 * - claude / codex 走钉版本适配器——检测列显示适配器是否已缓存，带「预热适配器」按钮（下载进本机缓存 + 握手验证，进度轮询 GET /agents）；
 * - 有「原生适配」备选的档位（claude=interactive、codex=headless），运行模式列是下拉框：选 ACP（默认）= 去掉覆盖里的 mode（跟随默认），
 *   选原生适配 = 写 mode。
 * 开关 / 模式写 agent-runner.profiles 的按名覆盖（只改该档位该字段，其余覆盖项原样保留）；档位覆盖由配置文件提供时只读。
 * 更细的改动（模型、权限策略、自定义端点）在下方通用配置面的「档位覆盖」JSON 里。
 * 视图（AgentProfilesView）与数据接线（AgentProfilesPanel）分开：前者是纯组件，单测静态渲染。
 */
import { useEffect, useRef } from 'react';
import { ReloadOutlined } from '@ant-design/icons';
import { Button, Select, Switch, Tag, Tooltip, message } from 'antd';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchAgentProfiles, warmupAgentAdapter } from '../../api/admin';
import { useConfig, useConfigMutation } from '../../hooks/useConfig';
import { useMessages, type Messages } from '../../i18n/messages';
import { BG_CONTAINER, BORDER_SUBTLE, FONT_UTILITY, STATUS_CRITICAL, STATUS_OK, STATUS_WARNING, TEXT_SECONDARY } from '../../theme/tokens';
import type { AgentCliStatus } from '../../types/api';
import { shortAgentVersion } from '../setup/SetupChecklist';

const NAMESPACE = 'agent-runner';
const QUERY_KEY_AGENTS = ['agents'] as const;
const GRID = '1.2fr 1.5fr 1.2fr 1.3fr 56px';
/** 预热进行中时轮询 GET /agents 的间隔。 */
const WARMUP_POLL_MS = 1_500;

type AgentsText = Messages['settings']['agents'];
export type ProfileOverrides = Record<string, Record<string, unknown>>;

function overridesOf(current: unknown): ProfileOverrides {
  return typeof current === 'object' && current !== null && !Array.isArray(current) ? (current as ProfileOverrides) : {};
}

/** 启停一个档位后的完整覆盖表（只改该档位的 enabled，其余档位与字段原样保留；非对象当空表）。 */
export function withProfileEnabled(current: unknown, name: string, enabled: boolean): ProfileOverrides {
  const base = overridesOf(current);
  return { ...base, [name]: { ...(base[name] ?? {}), enabled } };
}

/**
 * 切运行模式后的完整覆盖表：mode=undefined 表示回到默认（删掉该档位的 mode，跟随以后的默认值；删空的档位整条去掉），
 * 否则写 mode。其余档位与字段原样保留。
 */
export function withProfileMode(current: unknown, name: string, mode: string | undefined): ProfileOverrides {
  const base = overridesOf(current);
  const entry = { ...(base[name] ?? {}) };
  if (mode === undefined) delete entry.mode;
  else entry.mode = mode;
  const next: ProfileOverrides = { ...base, [name]: entry };
  if (Object.keys(entry).length === 0) delete next[name];
  return next;
}

/** 有没有正在进行的适配器预热（决定是否轮询）。 */
export function anyWarmupRunning(rows: readonly AgentCliStatus[] | undefined): boolean {
  return (rows ?? []).some((row) => row.adapter?.warmup?.state === 'running');
}

/** 本机检测列的主文案（✓ 已安装 2.1.281 / ✗ 未安装；适配器档位：✓ 适配器已缓存 0.85.0 / ⚠ 适配器未缓存 / 预热进度）。 */
export function detectText(agent: AgentCliStatus, t: AgentsText): string {
  const adapter = agent.adapter;
  if (adapter !== undefined) {
    const warmup = adapter.warmup;
    if (warmup?.state === 'running') {
      if (warmup.phase === 'downloading') return t.warmupPhases.downloading(warmup.percent ?? 0, Math.round((warmup.bytes ?? 0) / (1024 * 1024)));
      return warmup.phase === 'verifying' ? t.warmupPhases.verifying : t.warmupPhases.checking;
    }
    if (adapter.cached) return `✓ ${t.adapterCached(adapter.version)}`;
    return agent.found ? `⚠ ${t.adapterNotCached}` : `✗ ${t.adapterNotCached}`;
  }
  if (!agent.found) return `✗ ${t.notInstalled}`;
  const version = shortAgentVersion(agent.version);
  return version !== undefined ? `✓ ${t.found(version)}` : `✓ ${t.foundNoVersion}`;
}

/** 预热结果的一行说明（成功 / 失败原因 + 处理办法）；没有结果返回 undefined。 */
export function warmupResultText(agent: AgentCliStatus, t: AgentsText): { text: string; ok: boolean } | undefined {
  const warmup = agent.adapter?.warmup;
  if (warmup === undefined || warmup.state === 'running') return undefined;
  if (warmup.state === 'ok') {
    const seconds = Math.max(1, Math.round((warmup.durationMs ?? 0) / 1000));
    return { ok: true, text: warmup.downloaded === true ? t.warmupOk(seconds) : t.warmupOkCached };
  }
  return { ok: false, text: `${t.warmupFailed}：${t.warmupReasons[warmup.reason ?? 'unknown']}。${t.warmupAction}` };
}

function AdapterDetect({ agent, t, onWarmup, warmupPending }: { agent: AgentCliStatus; t: AgentsText; onWarmup: (agent: AgentCliStatus) => void; warmupPending: boolean }) {
  const adapter = agent.adapter;
  if (adapter === undefined) return null;
  const running = adapter.warmup?.state === 'running';
  const result = warmupResultText(agent, t);
  const color = running ? TEXT_SECONDARY : adapter.cached ? STATUS_OK : STATUS_WARNING;
  return (
    <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3, alignItems: 'flex-start' }}>
      <Tooltip title={agent.installHint}>
        <span data-adapter-state={running ? 'running' : adapter.cached ? 'cached' : 'cold'} style={{ color, fontFamily: FONT_UTILITY, fontSize: 11.5 }}>
          {detectText(agent, t)}
        </span>
      </Tooltip>
      {!adapter.cached && !running && <span style={{ color: TEXT_SECONDARY, fontSize: 10.5 }}>{t.adapterNotCachedHint(adapter.downloadMb)}</span>}
      {result !== undefined && (
        <Tooltip title={result.ok ? undefined : adapter.warmup?.detail}>
          <span data-warmup-result={result.ok ? 'ok' : 'failed'} style={{ color: result.ok ? STATUS_OK : STATUS_CRITICAL, fontSize: 10.5, lineHeight: 1.45 }}>
            {result.text}
          </span>
        </Tooltip>
      )}
      <Button size="small" loading={running || warmupPending} onClick={() => onWarmup(agent)} style={{ fontSize: 11 }}>
        {adapter.cached ? t.verify : t.warmup}
      </Button>
    </div>
  );
}

function ModeCell({ agent, t, disabled, onModeChange }: { agent: AgentCliStatus; t: AgentsText; disabled: boolean; onModeChange: (agent: AgentCliStatus, native: boolean) => void }) {
  const native = agent.nativeMode;
  // 有原生适配备选、且当前是 ACP 或该原生模式：下拉切换；其它（如档位写了别的模式）照常只显示
  if (native !== undefined && (agent.mode === 'acp' || agent.mode === native)) {
    return (
      <Tooltip title={agent.modeSummary}>
        <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
          <Select
            size="small"
            data-agent-mode={agent.name}
            value={agent.mode === 'acp' ? 'acp' : 'native'}
            disabled={disabled}
            popupMatchSelectWidth={false}
            style={{ width: '100%', maxWidth: 190 }}
            onChange={(value: string) => onModeChange(agent, value === 'native')}
            options={[
              { value: 'acp', label: t.modeAcpDefault },
              { value: 'native', label: t.modeNative },
            ]}
          />
          <span style={{ color: TEXT_SECONDARY, fontSize: 10.5 }}>
            {agent.mode === 'acp' ? (agent.viaNpx ? t.viaNpx : t.modes.acp) : t.modes[native]}
          </span>
        </span>
      </Tooltip>
    );
  }
  return (
    <Tooltip title={agent.modeSummary}>
      <span>
        {t.modes[agent.mode]}
        {agent.modeExplicit && <span style={{ color: TEXT_SECONDARY, fontSize: 10.5 }}> · {t.modeExplicit}</span>}
        {agent.viaNpx && <span style={{ display: 'block', color: TEXT_SECONDARY, fontSize: 10.5 }}>{t.viaNpx}</span>}
      </span>
    </Tooltip>
  );
}

export interface AgentProfilesViewProps {
  rows: AgentCliStatus[];
  t: AgentsText;
  fileLocked: boolean;
  saving: boolean;
  refreshing: boolean;
  loadFailed: boolean;
  onToggle: (agent: AgentCliStatus, enabled: boolean) => void;
  onRefresh: () => void;
  /** 预热适配器（缺省 = 不显示按钮的老用法）。 */
  onWarmup?: (agent: AgentCliStatus) => void;
  /** 切运行模式：native=true 切到原生适配，false 回到 ACP（默认）。 */
  onModeChange?: (agent: AgentCliStatus, native: boolean) => void;
  /** 正在发起预热请求的档位名。 */
  warmupPending?: string;
}

export function AgentProfilesView({ rows, t, fileLocked, saving, refreshing, loadFailed, onToggle, onRefresh, onWarmup, onModeChange, warmupPending }: AgentProfilesViewProps) {
  return (
    <div className="cpm-card cpm-settings-agents" style={{ background: BG_CONTAINER, border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 14, padding: '14px 16px' }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 10 }}>
        <div style={{ flex: 1, fontSize: 13, fontWeight: 600 }}>
          {t.title} <span style={{ fontWeight: 400, color: TEXT_SECONDARY, fontSize: 11 }}>{t.subtitle}</span>
        </div>
        <Button size="small" icon={<ReloadOutlined />} loading={refreshing} onClick={onRefresh}>
          {t.refresh}
        </Button>
      </div>
      {loadFailed && <div style={{ fontSize: 12, color: STATUS_WARNING }}>{t.loadFailed}</div>}
      <div role="table" style={{ display: 'flex', flexDirection: 'column' }}>
        <div role="row" style={{ display: 'grid', gridTemplateColumns: GRID, gap: 10, fontSize: 11, color: TEXT_SECONDARY, padding: '4px 0' }}>
          <span>{t.columns.profile}</span>
          <span>{t.columns.detect}</span>
          <span>{t.columns.mode}</span>
          <span>{t.columns.ability}</span>
          <span style={{ textAlign: 'right' }}>{t.columns.enabled}</span>
        </div>
        {rows.map((agent) => (
          <div
            key={agent.name}
            role="row"
            data-agent={agent.name}
            style={{ display: 'grid', gridTemplateColumns: GRID, gap: 10, alignItems: 'center', padding: '8px 0', borderTop: `1px solid ${BORDER_SUBTLE}`, fontSize: 12 }}
          >
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <b style={{ fontFamily: FONT_UTILITY }}>{agent.name}</b>
                {agent.isDefault && <Tag color="blue" style={{ margin: 0, fontSize: 10.5, lineHeight: '16px' }}>{t.defaultTag}</Tag>}
                {!agent.builtin && <Tag style={{ margin: 0, fontSize: 10.5, lineHeight: '16px' }}>{t.customTag}</Tag>}
              </div>
              <div style={{ color: TEXT_SECONDARY, fontSize: 11 }}>{agent.label}</div>
            </div>
            {agent.adapter !== undefined && onWarmup !== undefined ? (
              <AdapterDetect agent={agent} t={t} onWarmup={onWarmup} warmupPending={warmupPending === agent.name} />
            ) : (
              <Tooltip title={agent.found ? agent.path : agent.installHint}>
                <span style={{ color: agent.found ? STATUS_OK : TEXT_SECONDARY, fontFamily: FONT_UTILITY, fontSize: 11.5 }}>{detectText(agent, t)}</span>
              </Tooltip>
            )}
            {onModeChange !== undefined ? (
              <ModeCell agent={agent} t={t} disabled={fileLocked || saving} onModeChange={onModeChange} />
            ) : (
              <ModeCell agent={{ ...agent, nativeMode: undefined }} t={t} disabled onModeChange={() => undefined} />
            )}
            <span style={{ color: TEXT_SECONDARY, fontSize: 11.5, lineHeight: 1.5 }}>
              {t.questions[agent.questions]} · {agent.approvals ? t.approvalsYes : t.approvalsNo}
            </span>
            <span style={{ textAlign: 'right' }}>
              <Tooltip title={fileLocked ? t.fileLocked : undefined}>
                <Switch size="small" checked={agent.enabled} disabled={fileLocked || saving} onChange={(on) => onToggle(agent, on)} />
              </Tooltip>
            </span>
          </div>
        ))}
      </div>
      <div style={{ marginTop: 8, fontSize: 11.5, color: TEXT_SECONDARY, lineHeight: 1.55 }}>{t.hint}</div>
    </div>
  );
}

export function AgentProfilesPanel() {
  const m = useMessages();
  const t = m.settings.agents;
  const queryClient = useQueryClient();
  const agents = useQuery({
    queryKey: QUERY_KEY_AGENTS,
    queryFn: fetchAgentProfiles,
    // 预热进行中：轮询拿进度；结束即停
    refetchInterval: (query) => (anyWarmupRunning(query.state.data?.profiles) ? WARMUP_POLL_MS : false),
  });
  const config = useConfig(NAMESPACE);
  const mutation = useConfigMutation(NAMESPACE);
  const profilesField = config.data?.fields.find((field) => field.key === 'profiles');
  const warmup = useMutation({ mutationFn: (name: string) => warmupAgentAdapter(name) });

  // 预热从进行中变成完成 / 失败时提示一次
  const running = useRef(new Set<string>());
  useEffect(() => {
    const rows = agents.data?.profiles ?? [];
    for (const row of rows) {
      const state = row.adapter?.warmup?.state;
      if (state === 'running') {
        running.current.add(row.name);
      } else if (running.current.has(row.name)) {
        running.current.delete(row.name);
        if (state === 'ok') void message.success(t.warmupDone(row.name));
        else if (state === 'failed') void message.error(`${row.name}：${t.warmupFailed}`);
      }
    }
  }, [agents.data, t]);

  const toggle = async (agent: AgentCliStatus, on: boolean): Promise<void> => {
    try {
      await mutation.mutateAsync({ profiles: withProfileEnabled(profilesField?.value, agent.name, on) });
      void message.success(t.saved(agent.name, on));
      await queryClient.invalidateQueries({ queryKey: QUERY_KEY_AGENTS });
    } catch (error) {
      void message.error(`${t.saveFailed}：${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const changeMode = async (agent: AgentCliStatus, native: boolean): Promise<void> => {
    try {
      await mutation.mutateAsync({ profiles: withProfileMode(profilesField?.value, agent.name, native ? agent.nativeMode : undefined) });
      void message.success(t.modeSaved(agent.name, native));
      await queryClient.invalidateQueries({ queryKey: QUERY_KEY_AGENTS });
    } catch (error) {
      void message.error(`${t.saveFailed}：${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const startWarmup = async (agent: AgentCliStatus): Promise<void> => {
    try {
      await warmup.mutateAsync(agent.name);
      await queryClient.invalidateQueries({ queryKey: QUERY_KEY_AGENTS });
    } catch (error) {
      void message.error(`${t.warmupStartFailed}：${error instanceof Error ? error.message : String(error)}`);
    }
  };

  return (
    <AgentProfilesView
      rows={agents.data?.profiles ?? []}
      t={t}
      fileLocked={profilesField?.source === 'file'}
      saving={mutation.isPending}
      refreshing={agents.isFetching && !anyWarmupRunning(agents.data?.profiles)}
      loadFailed={agents.error !== null && agents.error !== undefined}
      onToggle={(agent, on) => void toggle(agent, on)}
      onRefresh={() => void agents.refetch()}
      onWarmup={(agent) => void startWarmup(agent)}
      onModeChange={(agent, native) => void changeMode(agent, native)}
      {...(warmup.isPending && warmup.variables !== undefined ? { warmupPending: warmup.variables } : {})}
    />
  );
}
