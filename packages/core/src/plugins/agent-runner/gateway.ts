/**
 * 子智能体管理面网关（就绪清单 / 能力页「子智能体」区块）：各档位的生效配置 + 本机检测（可执行文件、--version）
 * + claude / codex 的 ACP 适配器状态（是否已缓存、预热进度）与预热入口；
 * + 运行的查询与管理（listRuns / getRun / cancelRun：大脑工具 agent_status / agent_run_detail / cancel_agent 与
 *   admin-server 的 GET /agent-runner/runs 共用）+ 运行生命周期事件订阅（subscribe → 管理 WS agent_run.event）；
 * + 本机 CLI 进程扫描（scanLocal：大脑工具 scan_local_agents / agent_status 的「本机其它进程」与 GET /agent-runner/local-processes 共用）。
 */
import type { AgentAdapterStatus, AgentCliStatus, AgentRunnerGateway } from '@cpmo/protocol';
import { ACP_ADAPTERS, adapterCacheStatus, isAdapterDriver, type AdapterCacheStatus } from './adapters';
import { peekAgentBinary, probeAgentBinary, resolveAgentBinary, type AgentBinaryProbe } from './binaries';
import { AGENT_DRIVERS } from './drivers';
import type { AgentProfileView, AgentRunnerCenter } from './index';

/** ACP 模式下 claude / codex 走钉版本适配器：检测对象换成 npx（已缓存时用不到它）。 */
function probeTarget(view: AgentProfileView): { bin: string; viaNpx: boolean } {
  const viaNpx = view.effectiveMode === 'acp' && isAdapterDriver(view.driver);
  return { bin: viaNpx ? 'npx' : view.binPath, viaNpx };
}

function adapterStatus(view: AgentProfileView, center: AgentRunnerCenter | undefined, cache: AdapterCacheStatus): AgentAdapterStatus | undefined {
  if (!isAdapterDriver(view.driver)) return undefined;
  const info = ACP_ADAPTERS[view.driver];
  const warmup = center?.adapterWarmup(view.driver);
  return {
    spec: info.spec,
    version: info.version,
    cached: cache.cached,
    downloadMb: info.downloadMb,
    ...(cache.problem !== undefined ? { problem: cache.problem } : {}),
    ...(warmup !== undefined ? { warmup } : {}),
  };
}

function toStatus(view: AgentProfileView, center: AgentRunnerCenter | undefined, probe: AgentBinaryProbe | undefined): AgentCliStatus {
  const driver = AGENT_DRIVERS[view.driver];
  const capability = driver.modes[view.effectiveMode];
  const { bin, viaNpx } = probeTarget(view);
  const base = {
    name: view.name,
    driver: view.driver,
    label: driver.label,
    enabled: view.enabled,
    builtin: view.builtin,
    isDefault: view.name === (center?.config.defaultProfile ?? 'claude'),
    binPath: view.binPath,
    mode: view.effectiveMode,
    modeExplicit: view.mode !== undefined,
    approvals: capability?.approvals ?? false,
    questions: capability?.questions ?? 'none',
    viaNpx,
    ...(driver.nativeAlternative !== undefined ? { nativeMode: driver.nativeAlternative } : {}),
  } as const;
  if (viaNpx && isAdapterDriver(view.driver)) {
    // 已缓存：直接用宿主 node 起缓存里的入口，用不到 npx；没缓存：要靠 npx 现下载
    const info = ACP_ADAPTERS[view.driver];
    const cache = adapterCacheStatus(view.driver);
    const npxPath = probe?.path ?? resolveAgentBinary(bin);
    const npxFound = probe?.found ?? npxPath !== undefined;
    const found = cache.cached || npxFound;
    const adapter = adapterStatus(view, center, cache);
    return {
      ...base,
      modeSummary: `${capability?.summary ?? ''}（适配器 ${info.spec}）`,
      found,
      installHint: cache.cached
        ? `适配器 ${info.spec} 已缓存在本机，运行时不联网`
        : `首次运行要经 npx 联网下载 ${info.spec}（约 ${info.downloadMb} MB）：可在这里点「预热适配器」提前下好；需要 Node.js（npx）`,
      ...(cache.cached && cache.entry !== undefined ? { path: cache.entry } : npxPath !== undefined ? { path: npxPath } : {}),
      // 显示钉死的适配器版本（npx 自己的版本只附在后面），免得把 npm 版本号当成 CLI 版本
      ...(cache.cached ? { version: `${info.spec}（已缓存）` } : probe?.version !== undefined ? { version: `${info.spec}（npx ${probe.version}）` } : {}),
      ...(!found ? { error: `未找到 npx：适配器 ${info.spec} 还没缓存，首次运行要经 npx 下载（请安装 Node.js 22+）` } : {}),
      ...(adapter !== undefined ? { adapter } : {}),
    };
  }
  const resolved = probe?.path ?? resolveAgentBinary(bin);
  const found = probe?.found ?? resolved !== undefined;
  const error = probe?.error ?? (found ? undefined : `未找到可执行文件：${bin}`);
  return {
    ...base,
    modeSummary: capability?.summary ?? '',
    found,
    installHint: driver.installHint,
    ...(resolved !== undefined ? { path: resolved } : {}),
    ...(probe?.version !== undefined ? { version: probe.version } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

export function createAgentRunnerGateway(center: AgentRunnerCenter | undefined): AgentRunnerGateway {
  const views = (): AgentProfileView[] => center?.profiles() ?? [];
  const versionArgs = (view: AgentProfileView): string[] => (probeTarget(view).viaNpx ? ['--version'] : AGENT_DRIVERS[view.driver].versionArgs);
  const peek = (view: AgentProfileView): AgentBinaryProbe | undefined => peekAgentBinary(probeTarget(view).bin, versionArgs(view));
  return {
    list: () => views().map((view) => toStatus(view, center, peek(view))),
    refresh: async () => {
      const list = views();
      const probes = await Promise.all(list.map((view) => probeAgentBinary(probeTarget(view).bin, versionArgs(view))));
      return list.map((view, index) => toStatus(view, center, probes[index]));
    },
    warmup: (name) => {
      const view = views().find((item) => item.name === name);
      if (view === undefined) return undefined;
      if (center !== undefined && probeTarget(view).viaNpx && isAdapterDriver(view.driver)) center.warmAdapter(view.driver);
      return toStatus(view, center, peek(view));
    },
    listRuns: (query) => center?.listRuns(query) ?? { active: [], recent: [], maxConcurrent: 0, generatedAt: Date.now() },
    getRun: (runId) => center?.getRun(runId),
    cancelRun: (runId, options) =>
      center?.cancelRun(runId, options) ?? { ok: false, reason: 'not-found', message: '子智能体插件（agent-runner）没有装配，没有可停的运行。' },
    subscribe: (listener) => center?.subscribeRuns(listener) ?? (() => undefined),
    countsByTask: () => center?.countsByTask() ?? { counts: {}, generatedAt: Date.now() },
    scanLocal: (options) =>
      center?.scanLocal(options) ?? Promise.resolve({ generatedAt: Date.now(), profiles: [], ownProcesses: 0, sources: [], problems: ['子智能体插件（agent-runner）没有装配，没有可扫的档位'] }),
  };
}
