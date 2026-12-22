/**
 * kernel 承载交互面的两种运行形态（v2 二期 B4；回路实现在 kernel-duplex.ts）：
 *
 * - kernel-serve 模式（CPMO_MODE=kernel-serve，第一段）：不起 @cpmo/core（无 Cordis /
 *   sqlite / o5-adapter / brain），admin-server 直接以 cpmrt serve 为会话与语音模型后端——
 *   /ws/interaction 的每个浏览器连接经 kernel duplex 回路连 `CPM_KERNEL_SERVE_WS` 的
 *   ACP over WS 面。REST /api/v1 路由在（网关缺席项照常 503）：管理面读端（配置 / 任务 /
 *   台账等依赖 core 的）在此模式下不可用——「本产品栈完整跑在 kernel 上」的第一段边界，不伪造数据。
 *   起法：`CPMO_MODE=kernel-serve CPM_KERNEL_SERVE_WS=ws://127.0.0.1:8090 \
 *   [ADMIN_PORT=46300] [CPM_WEB_DIST=…] node dist/index.js`（dev：tsx watch src/index.ts）。
 * - 混合模式（CPMO_MODE=hybrid，第二段）：`startServer()` 正常拉起 @cpmo/core——REST
 *   管理面（配置 / 任务 / 台账 / 体检 / 拓扑…全部网关）原样在位；只把 /ws/interaction 的
 *   双工回路换成 kernel duplex 工厂（session-bridge 的 pickDuplex：注入工厂 > core 交互桥网关）。
 *   core 的 fork→o5-adapter 回路因此不再被 /ws/interaction 创建——同一会话不会出现两个后端；
 *   裁剪是结构性的（连接本就惰性：core 回路不实例化就不会连 O5），不需要配置层禁用 o5-adapter
 *   （它还在被管理面读：原生配方网关 / 体检 / 设置页配置面）。
 *   起法：`CPMO_MODE=hybrid CPM_KERNEL_SERVE_WS=ws://127.0.0.1:8090 … node dist/index.js`。
 */
import { createAdminServer, startServer, type AdminServer, type StartedServer, installShutdownSignals } from './index';
// type-only：kernel-serve 纯内核形态不加载 @cpmo/core（startServer 运行时才动态 import）；这里只借类型
import type { AppOptions } from '@cpmo/core';
import { createKernelDuplexFactory, type KernelDuplexOptions } from './kernel-duplex';
import { API_PREFIX, DEFAULT_PORT, ENV_KERNEL_SERVE_WS } from './constants';
import { parseAllowedHosts, ENV_ALLOWED_HOSTS, type HostGuardConfig } from './host-guard';

/** kernel-serve 模式下可编程启动的入参。 */
export interface KernelServeOptions {
  /** cpmrt serve 的 WS 地址。 */
  kernelUrl: string;
  /** 监听端口（缺省 ADMIN_PORT || 46300）。 */
  port?: number;
  /** admin-web 产物目录（给了才托管静态前端）。 */
  webDist?: string;
  /** kernel duplex 回路选项（headers / cwd / 超时）。 */
  duplex?: Omit<KernelDuplexOptions, 'url'>;
}

export interface KernelServeServer extends AdminServer {
  /** 回路工厂（测试可复用断言）。 */
  readonly kernelUrl: string;
}

/** 混合模式下可编程启动的入参。 */
export interface HybridServerOptions {
  /** cpmrt serve 的 WS 地址。 */
  kernelUrl: string;
  /** 监听端口（缺省 ADMIN_PORT || 46300）。 */
  port?: number;
  /** 监听地址（缺省 CPM_BIND_HOST；都没有 = 所有网卡，与 startServer 同口径）。 */
  host?: string;
  /** admin-web 产物目录（缺省 CPM_WEB_DIST；都没有 = 不托管前端）。 */
  webDist?: string;
  /** kernel duplex 回路选项（headers / cwd / 超时）。 */
  duplex?: Omit<KernelDuplexOptions, 'url'>;
  /** 透传 @cpmo/core createApp（测试指到临时库 / 临时工作区）。 */
  appOptions?: AppOptions;
}

/** 混合模式的产物：startServer 的全部字段（含 core ctx）+ 回路后端地址。 */
export interface HybridServer extends StartedServer {
  readonly kernelUrl: string;
}

function envValue(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value !== undefined && value !== '' ? value : undefined;
}

/** Host/Origin 守卫（与 index.ts 独立运行同一口径：只有设置了 CPM_ALLOWED_HOSTS 才启用）。 */
function kernelServeGuard(): HostGuardConfig | undefined {
  const extraHosts = parseAllowedHosts(process.env[ENV_ALLOWED_HOSTS]);
  return extraHosts !== undefined ? { loopback: true, extraHosts } : undefined;
}

/** 起 kernel-serve 模式的 admin-server（不依赖 @cpmo/core，进程内零 core 插件）。 */
export async function startKernelServeServer(options: KernelServeOptions): Promise<KernelServeServer> {
  if (options.kernelUrl === '') throw new Error('kernelUrl 不能为空（CPM_KERNEL_SERVE_WS）');
  const port = options.port ?? Number(process.env.ADMIN_PORT ?? DEFAULT_PORT);
  const webDist = options.webDist ?? envValue('CPM_WEB_DIST');
  const guard = kernelServeGuard();
  const log = (line: string): void => {
    // eslint-disable-next-line no-console
    console.log(`[kernel-serve] ${line}`);
  };
  const admin = await createAdminServer(port, {
    ...(guard !== undefined ? { guard } : {}),
    ...(webDist !== undefined ? { webDist } : {}),
    createDuplex: createKernelDuplexFactory({ ...options.duplex, url: options.kernelUrl, log }),
  });
  return { ...admin, kernelUrl: options.kernelUrl };
}

/** 起混合模式的 admin-server：core 全管理面 + /ws/interaction 交互面经 cpmrt。 */
export async function startHybridServer(options: HybridServerOptions): Promise<HybridServer> {
  if (options.kernelUrl === '') throw new Error('kernelUrl 不能为空（CPM_KERNEL_SERVE_WS）');
  const log = (line: string): void => {
    // eslint-disable-next-line no-console
    console.log(`[hybrid] ${line}`);
  };
  const started = await startServer({
    ...(options.port !== undefined ? { port: options.port } : {}),
    ...(options.host !== undefined ? { host: options.host } : {}),
    ...(options.webDist !== undefined ? { webDist: options.webDist } : {}),
    ...(options.appOptions !== undefined ? { appOptions: options.appOptions } : {}),
    // 交互面整体改经 cpmrt：session bridge 恒取注入工厂（pickDuplex），core 的 fork→o5-adapter
    // 回路不再被 /ws/interaction 创建——REST 管理面网关不受影响，照常全量接通
    createDuplex: createKernelDuplexFactory({ ...options.duplex, url: options.kernelUrl, log }),
  });
  return { ...started, kernelUrl: options.kernelUrl };
}

/**
 * CLI 入口（index.ts main 按 CPMO_MODE（兼容旧名 CPM_HARNESS_MODE）分流进来）。
 * 服务型形态：启动完成后**不返回**（进程由 http server 的事件循环撑住），收到 SIGINT/SIGTERM
 * 优雅收尾后才以退出码结束——index.ts 的 main 块在 promise 兑现时 process.exit，若启动后立即
 * 返回 0 会把服务当场带走（B4 第一段落下的坑，混合模式一并修正）。
 */
export async function runKernelServeMode(): Promise<number> {
  const kernelUrl = envValue(ENV_KERNEL_SERVE_WS);
  if (kernelUrl === undefined) {
    // eslint-disable-next-line no-console
    console.error(`kernel-serve 模式需要 ${ENV_KERNEL_SERVE_WS}（cpmrt serve 的 WS 地址，如 ws://127.0.0.1:8090）`);
    return 2;
  }
  const stopped = installServerShutdown<KernelServeServer>(() => startKernelServeServer({ kernelUrl }), kernelUrl, 'kernel-serve');
  return stopped;
}

/** 混合模式 CLI 入口（CPMO_MODE=hybrid）。生命周期与 kernel-serve 同：收尾前不返回。 */
export async function runHybridMode(): Promise<number> {
  const kernelUrl = envValue(ENV_KERNEL_SERVE_WS);
  if (kernelUrl === undefined) {
    // eslint-disable-next-line no-console
    console.error(`hybrid 模式需要 ${ENV_KERNEL_SERVE_WS}（cpmrt serve 的 WS 地址，如 ws://127.0.0.1:8090）`);
    return 2;
  }
  const stopped = installServerShutdown<HybridServer>(() => startHybridServer({ kernelUrl }), kernelUrl, 'hybrid');
  return stopped;
}

/**
 * 服务型 CLI 入口的公共骨架：装信号处理 → 起服务 → 打横幅 → 挂到优雅收尾完成才 resolve。
 * `installShutdownSignals` 自己在 close() 兑现后 process.exit（超时强杀）；这里的 resolve 只在
 * 进程没被它带走的场合（注入了 exit 的测试）兜底返回退出码。
 */
function installServerShutdown<T extends { close(): Promise<void>; port: number }>(
  start: () => Promise<T>,
  kernelUrl: string,
  mode: 'kernel-serve' | 'hybrid',
): Promise<number> {
  let server: T | undefined;
  let exitCode = 0;
  const stopped = new Promise<number>((resolve) => {
    installShutdownSignals(async () => {
      try {
        await server?.close();
      } catch {
        exitCode = 1;
      }
      resolve(exitCode);
    });
  });
  return start()
    .then((started) => {
      server = started;
      // eslint-disable-next-line no-console
      console.log(
        `CPM-o Desktop admin-server (${mode}) listening on http://localhost:${started.port}${API_PREFIX} — ` +
          (mode === 'hybrid' ? `REST: @cpmo/core, duplex backend: ${kernelUrl}` : `duplex backend: ${kernelUrl}`),
      );
      return stopped;
    })
    .catch(async (error: unknown) => {
      // 启动失败：可能已拿到部分资源（http / WS），尽力关掉再上抛
      await server?.close().catch(() => undefined);
      throw error;
    });
}
