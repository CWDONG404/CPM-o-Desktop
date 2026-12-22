/**
 * `cpm-harness eval-bridge` 进程入口：只起 core（不起 admin-server 的 HTTP / WS 管理面，不装载依赖浏览器端口的感知链 /
 * 桌宠），由 eval-bridge 插件反连外部评测 harness，平台 control{close}（或隧道模式的 session.close）→ 告别帧 → 以退出码 0 结束。
 * `--protocol` / `--profile` 选评测协议与运行档位（环境变量 CPM_EVAL_PROTOCOL / CPM_EVAL_PROFILE，配置 evalBridge.protocol / profile）。
 *
 * 等价入口：`CPMO_MODE=eval-bridge node packages/admin-server/dist/index.js`（旧名 `CPM_HARNESS_MODE` 仍识别；admin-server 主块转到这里）、
 * 沙盒启动器 `bin/cpm-harness eval-bridge --url "$CPM_EVAL_BRIDGE_URL" --session "$CPM_EVAL_SESSION_ID"`。
 * 参数解析在 plugins/eval-bridge/cli-args.ts；运行参数优先级：命令行 > 环境变量 > 配置文件 > 设置页 > 默认。
 */
import { createApp, type App } from './index';
import {
  ENV_EVAL_BRIDGE_RECONNECT,
  ENV_EVAL_BRIDGE_URL,
  ENV_EVAL_PROFILE,
  ENV_EVAL_PROTOCOL,
  ENV_EVAL_SESSION_ID,
  ENV_HARNESS_MODE,
  ENV_HARNESS_MODE_LEGACY,
  EVAL_BRIDGE_EXIT,
  EVAL_BRIDGE_MODE,
  EVAL_BRIDGE_USAGE,
  parseEvalBridgeArgs,
} from './plugins/eval-bridge';

/** eval-bridge 模式不装载的插件（目录名）：唤醒词 / 人脸感知链、桌宠——都依赖浏览器端 / 桌面壳，评测沙盒里没有。 */
export const EVAL_BRIDGE_EXCLUDED_PLUGINS: readonly string[] = ['perception', 'pet'];
/** app.stop() 的上限：原生模块（onnxruntime / sherpa）偶尔拖住退出，到点直接返回退出码。 */
const APP_STOP_TIMEOUT_MS = 5_000;

export interface EvalBridgeCliIo {
  log: (line: string) => void;
  error: (line: string) => void;
  env: NodeJS.ProcessEnv;
  /** 信号源（缺省 process；测试注入）。 */
  signals?: Pick<NodeJS.EventEmitter, 'on' | 'off'>;
}

const defaultIo: EvalBridgeCliIo = {
  // eslint-disable-next-line no-console
  log: (line) => console.log(line),
  // eslint-disable-next-line no-console
  error: (line) => console.error(line),
  env: process.env,
  signals: process,
};

function withTimeout(promise: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    promise.then(() => resolve(), () => resolve()).finally(() => clearTimeout(timer));
  });
}

/** 运行到结束，返回退出码（不自己 process.exit；require.main 块负责）。 */
export async function runEvalBridgeCli(argv: readonly string[], ioOverrides: Partial<EvalBridgeCliIo> = {}): Promise<number> {
  const io: EvalBridgeCliIo = { ...defaultIo, ...ioOverrides };
  const args = parseEvalBridgeArgs(argv);
  if (args.help) {
    io.log(EVAL_BRIDGE_USAGE);
    return EVAL_BRIDGE_EXIT.OK;
  }
  if (args.errors.length > 0) {
    for (const line of args.errors) io.error(line);
    io.error(EVAL_BRIDGE_USAGE);
    return EVAL_BRIDGE_EXIT.MISCONFIGURED;
  }
  // 命令行 → 环境变量（插件按「环境变量 > 配置」取值；同一进程里其它读这些变量的组件口径一致）
  // 新旧两个名字都写：同进程 / 子进程里可能还有只认旧名的读取方（仓外脚本、已发布的沙盒组件）
  io.env[ENV_HARNESS_MODE] = EVAL_BRIDGE_MODE;
  io.env[ENV_HARNESS_MODE_LEGACY] = EVAL_BRIDGE_MODE;
  if (args.url !== undefined) io.env[ENV_EVAL_BRIDGE_URL] = args.url;
  if (args.session !== undefined) io.env[ENV_EVAL_SESSION_ID] = args.session;
  if (args.reconnect !== undefined) io.env[ENV_EVAL_BRIDGE_RECONNECT] = args.reconnect ? '1' : '0';
  if (args.protocol !== undefined) io.env[ENV_EVAL_PROTOCOL] = args.protocol;
  if (args.profile !== undefined) io.env[ENV_EVAL_PROFILE] = args.profile;
  // 评测沙盒里绝不静默联网下载模型（本机转写 / 声纹锁）；调用方显式设了的不动
  io.env.CPM_ASR_AUTO_DOWNLOAD ??= '0';
  io.env.CPM_SPEAKER_LOCK_AUTO_DOWNLOAD ??= '0';

  let app: App;
  try {
    app = await createApp({
      excludePlugins: EVAL_BRIDGE_EXCLUDED_PLUGINS,
      ...(args.configFile !== undefined ? { configFile: args.configFile } : {}),
      ...(args.dbFile !== undefined ? { dbPath: args.dbFile } : {}),
    });
  } catch (error) {
    io.error(`[eval-bridge] core 启动失败：${error instanceof Error ? error.message : String(error)}`);
    return EVAL_BRIDGE_EXIT.MISCONFIGURED;
  }
  const center = app.ctx.evalBridge;
  if (center === undefined) {
    io.error('[eval-bridge] eval-bridge 插件未装载（dist/plugins/eval-bridge 缺失？）');
    await withTimeout(app.stop(), APP_STOP_TIMEOUT_MS);
    return EVAL_BRIDGE_EXIT.MISCONFIGURED;
  }
  io.log(`[eval-bridge] core 已启动，插件：${app.plugins.map((plugin) => plugin.name).join(', ')}`);

  // 信号：第一次优雅收尾（bye → close），第二次直接按退出码 1 结束
  let signalled = false;
  const onSignal = (signal: NodeJS.Signals): void => {
    if (signalled) {
      io.error(`[eval-bridge] 再次收到 ${signal}，立即退出`);
      process.exit(EVAL_BRIDGE_EXIT.FATAL);
    }
    signalled = true;
    io.log(`[eval-bridge] 收到 ${signal}，正在收尾…`);
    center.stop(`signal:${signal}`);
  };
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];
  for (const signal of signals) io.signals?.on(signal, onSignal);

  center.start();
  const outcome = await center.whenFinished();
  for (const signal of signals) io.signals?.off(signal, onSignal);
  await withTimeout(app.stop(), APP_STOP_TIMEOUT_MS);
  return outcome.code;
}

if (require.main === module) {
  runEvalBridgeCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      // eslint-disable-next-line no-console
      console.error(`[eval-bridge] 异常退出：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      process.exit(EVAL_BRIDGE_EXIT.FATAL);
    },
  );
}
