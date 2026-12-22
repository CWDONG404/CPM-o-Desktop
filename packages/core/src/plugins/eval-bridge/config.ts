/**
 * eval-bridge 配置面与运行参数解析（从 index.ts 拆出，保持单文件 ≤300 行）。
 *
 * 取值优先级：显式 start() 入参 > 环境变量（CPM_EVAL_*）> 配置（文件 > 设置页 > 默认）。
 */
import { z } from 'zod';
import { INPUT_SAMPLE_RATE, OUTPUT_SAMPLE_RATE, PRODUCT_ENV_ALIASES } from '@cpmo/protocol';
import { defineConfigSpec } from '../../services/configurable';

export const EVAL_BRIDGE_NAMESPACE = 'evalBridge';
export const ENV_EVAL_BRIDGE_URL = 'CPM_EVAL_BRIDGE_URL';
export const ENV_EVAL_SESSION_ID = 'CPM_EVAL_SESSION_ID';
export const ENV_EVAL_TOOL_GATEWAY_URL = 'CPM_EVAL_TOOL_GATEWAY_URL';
export const ENV_EVAL_BRIDGE_RECONNECT = 'CPM_EVAL_BRIDGE_RECONNECT';
/** 协议 / 档位的环境变量（取值见 face-options.ts）。 */
export const ENV_EVAL_PROTOCOL = 'CPM_EVAL_PROTOCOL';
export const ENV_EVAL_PROFILE = 'CPM_EVAL_PROFILE';
export const ENV_HARNESS_MODE = 'CPMO_MODE';
/** 更名前的旧名，继续识别（若干演示仓 / 评测平台 / 数据工厂与已发布的沙盒 hooks 仍在设它）。 */
export const ENV_HARNESS_MODE_LEGACY = PRODUCT_ENV_ALIASES[ENV_HARNESS_MODE];
export const EVAL_BRIDGE_MODE = 'eval-bridge';
/** 平台默认帧长（ready.frame_ms 缺省时用）。 */
export const DEFAULT_FRAME_MS = 100;

/** 进程退出码（CLI 原样透出）。 */
export const EVAL_BRIDGE_EXIT = {
  /** 平台 control{close} → bye，正常结束。 */
  OK: 0,
  /** 会话致命错误（语音模型未配置 / 连不上 / 被关闭…），已发 error 帧。 */
  FATAL: 1,
  /** 参数 / 依赖缺失。 */
  MISCONFIGURED: 2,
  /** 与平台的连接断开且未能重连。 */
  CONNECTION_LOST: 3,
} as const;

export const evalBridgeConfigSpec = defineConfigSpec({
  namespace: EVAL_BRIDGE_NAMESPACE,
  label: '评测桥（外部评测 harness）',
  description:
    '作为被评测 Agent 反连你自己的评测平台（eval_bridge_v1 协议）。默认关闭，也没有缺省地址——要用就得自己填平台地址；沙盒里由启动参数 / 环境变量启用。',
  blankMeansUnset: ['url', 'sessionId'],
  schema: z.object({
    enabled: z.boolean(),
    url: z.string(),
    sessionId: z.string(),
    inRate: z.number().int().min(8_000).max(48_000),
    outRate: z.number().int().min(8_000).max(48_000),
    frameMs: z.number().int().min(10).max(1_000),
    reconnect: z.boolean(),
    protocol: z.enum(['eval_bridge_v1', 'o5_semantic_v3', 'gpt_live']),
    profile: z.string(),
  }),
  defaults: {
    enabled: false,
    url: '',
    sessionId: '',
    inRate: INPUT_SAMPLE_RATE,
    outRate: OUTPUT_SAMPLE_RATE,
    frameMs: DEFAULT_FRAME_MS,
    reconnect: false,
    protocol: 'eval_bridge_v1',
    profile: 'full',
  },
  uiHints: {
    enabled: {
      label: '启用',
      help: '开启后进程启动即反连评测平台（需要 url）。CLI `cpm-harness eval-bridge` / CPMO_MODE=eval-bridge（旧名 CPM_HARNESS_MODE 仍识别）不看此开关。',
      tier: 'advanced',
    },
    url: {
      label: '平台地址',
      help: '你自己的评测平台地址，形如 wss://<平台主机>/bridge/v1/sessions/<token>（这类令牌通常一次性）。没有缺省值：留空 = 不反连。环境变量 CPM_EVAL_BRIDGE_URL 优先。',
      tier: 'advanced',
    },
    sessionId: {
      label: '会话 id',
      help: '平台会话 id（只作日志对账，以 ready.session_id 为准）；CPM_EVAL_SESSION_ID 优先。',
      tier: 'advanced',
    },
    inRate: { label: '上行采样率', help: 'hello 里声明的用户音频采样率（Hz）。非 16000 时先重采样再喂语音模型。', tier: 'advanced' },
    outRate: { label: '下行采样率', help: 'hello 里声明的模型音频采样率（Hz）。非 24000 时模型 24k 输出先重采样再上报。', tier: 'advanced' },
    frameMs: { label: '帧长（ms）', help: '平台音频帧长的预期值；以 ready.frame_ms 为准。', tier: 'advanced' },
    reconnect: {
      label: '断线重连一次',
      help: '非我方断开时隔 1 秒重连一次（令牌一次性，多数平台会拒）；关=断开即以退出码 3 结束。隧道协商为服务端形态时断开即退出码 3，不重连。',
      tier: 'advanced',
    },
    protocol: {
      label: '评测协议',
      help:
        'hello 里协商的协议：eval_bridge_v1（默认，原有桥协议）；o5_semantic_v3 / gpt_live = ready 之后这条连接切换为对应协议、' +
        'harness 当服务端、平台当客户端（帧形状与真实 MiniCPM-o 5.5 网关 / GPT-Live 一样）。命令行 --protocol / 环境变量 CPM_EVAL_PROTOCOL 优先。',
      tier: 'advanced',
    },
    profile: {
      label: '评测档位',
      help: '本次评测以哪个运行档位（interaction.profiles：full / frontend-only / duplex-only…）建回路；留空 = full。命令行 --profile / 环境变量 CPM_EVAL_PROFILE 优先。未知档位名直接以退出码 2 结束。',
      tier: 'advanced',
    },
  },
});

export type EvalBridgeConfig = z.infer<typeof evalBridgeConfigSpec.schema>;

export interface EvalBridgeStartOptions {
  url?: string;
  sessionId?: string;
  reconnect?: boolean;
  toolGatewayUrl?: string;
  /** 评测协议（face-options.ts 解析；缺省 eval_bridge_v1）。 */
  protocol?: string;
  /** 评测档位名（缺省 full；未知档位 → 退出码 2）。 */
  profile?: string;
}

export interface EvalBridgeResolvedOptions {
  url: string;
  sessionId: string;
  reconnect: boolean;
  toolGatewayUrl: string;
  inRate: number;
  outRate: number;
  frameMs: number;
}

export interface EvalBridgeOutcome {
  code: number;
  reason: string;
}

/**
 * 环境变量别名表（规范名 → 按读取优先级排列的别名），由可选的 `legacy-env` 模块登记自己。
 *
 * 没有那份模块时表为空，`envText` / `envBool` 只认规范名 —— 这是缺省形态。
 * 要让一批历史名字继续可用（某个部署的启动器还在注入旧名，一时改不动），放一份
 * `legacy-env.ts` 调 `registerLegacyEvalEnvAliases` 登记即可，本文件不用动。
 *
 * 注意：走 CommonJS require，**只在编译产物（dist）里生效**；vitest 直接跑 TS 源码时
 * 解析不到，所以要在测试里验别名回落，请在测试顶部显式 import 那份模块。
 */
const LEGACY_ENV_MODULE = ['.', 'legacy-env'].join('/');
let legacyEnvAliases: Record<string, readonly string[]> = {};
let legacyEnvLoaded = false;

/** 供可选的别名表登记自己；没有别名表时无人调用，表保持为空。 */
export function registerLegacyEvalEnvAliases(aliases: Readonly<Record<string, readonly string[]>>): void {
  legacyEnvAliases = { ...legacyEnvAliases, ...aliases };
  legacyEnvLoaded = true;
}

function legacyNamesOf(name: string): readonly string[] {
  if (!legacyEnvLoaded) {
    legacyEnvLoaded = true;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      require(LEGACY_ENV_MODULE);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      // 没有这份文件 = 不带别名，属正常形态；其它错误（那份表自己坏了）要说出来，但不拦启动
      if (code !== 'MODULE_NOT_FOUND' && code !== 'ERR_MODULE_NOT_FOUND') {
        console.warn(`[eval-bridge] 环境变量别名表加载失败：${String(error)}`);
      }
    }
  }
  return legacyEnvAliases[name] ?? [];
}

function readEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value !== undefined && value !== '' ? value : undefined;
}

export function envText(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = readEnv(env, name);
  if (direct !== undefined) return direct;
  for (const legacy of legacyNamesOf(name)) {
    const value = readEnv(env, legacy);
    if (value !== undefined) return value;
  }
  return undefined;
}

export function envBool(env: NodeJS.ProcessEnv, name: string): boolean | undefined {
  const value = envText(env, name)?.toLowerCase();
  if (value === undefined) return undefined;
  return value === '1' || value === 'true' || value === 'yes' || value === 'on';
}

/** 是否处于 eval-bridge 模式（CLI / 启动器经环境变量切换；新名优先、旧名回落）。 */
export function isEvalBridgeMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return (envText(env, ENV_HARNESS_MODE) ?? envText(env, ENV_HARNESS_MODE_LEGACY)) === EVAL_BRIDGE_MODE;
}

/** 显式入参 > 环境变量 > 配置。 */
export function resolveEvalBridgeOptions(
  config: EvalBridgeConfig,
  env: NodeJS.ProcessEnv,
  overrides: EvalBridgeStartOptions = {},
): EvalBridgeResolvedOptions {
  return {
    url: (overrides.url ?? envText(env, ENV_EVAL_BRIDGE_URL) ?? config.url).trim(),
    sessionId: (overrides.sessionId ?? envText(env, ENV_EVAL_SESSION_ID) ?? config.sessionId).trim(),
    reconnect: overrides.reconnect ?? envBool(env, ENV_EVAL_BRIDGE_RECONNECT) ?? config.reconnect,
    toolGatewayUrl: overrides.toolGatewayUrl ?? envText(env, ENV_EVAL_TOOL_GATEWAY_URL) ?? '',
    inRate: config.inRate,
    outRate: config.outRate,
    frameMs: config.frameMs,
  };
}
