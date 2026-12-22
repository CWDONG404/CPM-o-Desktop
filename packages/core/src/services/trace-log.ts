/**
 * trace-log —— JSONL 流水账 service（移植自更早那版桌宠的 src/main/trace.ts）。
 *
 * - 文件：data/trace/trace-YYYY-MM-DD.jsonl，每行 {ts, kind, summary, data}；
 * - compactTraceValue()：字符串截 500、数组取前 20、递归深度 3，
 *   key 命中 /key|token|password|secret/i 一律打码 '***'（密钥绝不落盘）；
 * - 开关走配置中心 namespace 'developer'（enabled && traceLog，页面可改热生效）；
 * - 落账入口：AgentBus 全 topic 订阅（Fork copy#3 观测面的文件侧）；
 *   append() 公开给其他服务/插件复用（问答、工具调用等自定义 kind）。
 *
 * 旁路纪律：append() 永不抛错——流水账失败只丢本条，绝不反噬业务
 * （同 MetricsCenter.record / WireLedgerService.record 的教训）。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { Context } from 'cordis';
import { z } from 'zod';
import { DEFAULT_DB_FILE } from '../constants';
import { BUS_TOPIC_ALL } from './agent-bus';
import { ConfigurablePlugin, defineConfigSpec } from './configurable';

declare module 'cordis' {
  interface Context {
    traceLog: TraceLogService;
  }
}

/** 流水账目录默认位置（与 SQLite 库同级：data/trace/）。 */
export const DEFAULT_TRACE_DIR = path.join(path.dirname(DEFAULT_DB_FILE), 'trace');

/** 敏感 key 打码规则（命中即整值替换为 '***'，不看值类型）。 */
const SENSITIVE_KEY_PATTERN = /key|token|password|secret/i;

/** compact 截断/收束参数（与被移植的 trace.ts 对齐）。 */
const COMPACT_MAX_STRING = 500;
const COMPACT_MAX_ARRAY = 20;
const COMPACT_MAX_DEPTH = 3;

// ─────────────────────────────────────────────────────────────
// 配置面：namespace 'developer'
// ─────────────────────────────────────────────────────────────

export const developerConfigSpec = defineConfigSpec({
  namespace: 'developer',
  label: '开发者',
  description: '开发者模式观测项：JSONL 流水账等（默认关闭，不占磁盘）。',
  schema: z.object({
    enabled: z.boolean(),
    traceLog: z.boolean(),
  }),
  defaults: {
    enabled: false,
    traceLog: true,
  },
  uiHints: {
    enabled: { label: '开发者模式', help: '总开关：关闭时全部开发者观测项不生效。', tier: 'common' },
    traceLog: {
      label: '流水账',
      help: '把 AgentBus 全部消息逐条追加到 data/trace/trace-YYYY-MM-DD.jsonl（敏感字段已打码）。',
      tier: 'common',
    },
  },
});

// ─────────────────────────────────────────────────────────────
// compact：截断大值 + 敏感 key 打码（纯函数，可单测）
// ─────────────────────────────────────────────────────────────

/**
 * 收束任意值使流水账可读且不落敏感大数据：
 * 字符串 >500 截断并标注原长；数组取前 20 项；对象递归深度 3；
 * key 命中 /key|token|password|secret/i 的字段整值打码 '***'。原值不被修改。
 */
export function compactTraceValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value.length > COMPACT_MAX_STRING ? `${value.slice(0, COMPACT_MAX_STRING)}…(${value.length})` : value;
  }
  if (typeof value !== 'object' || depth > COMPACT_MAX_DEPTH) return value;
  if (Array.isArray(value)) {
    return value.slice(0, COMPACT_MAX_ARRAY).map((item) => compactTraceValue(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SENSITIVE_KEY_PATTERN.test(key) ? '***' : compactTraceValue(child, depth + 1);
  }
  return out;
}

// ─────────────────────────────────────────────────────────────
// service
// ─────────────────────────────────────────────────────────────

export interface TraceLogOptions {
  /** 流水账目录（默认 data/trace；测试指到临时目录）。 */
  dir?: string;
}

export class TraceLogService extends ConfigurablePlugin<typeof developerConfigSpec.schema> {
  private readonly dir: string;
  /** 目录已确保存在（每进程只 mkdir 一次）。 */
  private dirReady = false;

  constructor(ctx: Context, options: TraceLogOptions = {}) {
    super(ctx, developerConfigSpec);
    this.dir = options.dir ?? DEFAULT_TRACE_DIR;
    // AgentBus 全 topic 订阅落账（订阅常驻，写不写由开关在 append 内 gate）
    const unsubscribe = ctx.bus.subscribe(BUS_TOPIC_ALL, (message) => {
      this.append(`bus.${message.topic}`, message.summary, message);
    }, { subscriber: 'trace-log' });
    ctx.on('dispose', unsubscribe);
  }

  /** 流水账是否生效（developer.enabled && developer.traceLog；基类 enabled 是模块级开关）。 */
  traceEnabled(): boolean {
    return this.config.enabled && this.config.traceLog;
  }

  /** 当天流水账文件路径。 */
  filePath(now: Date = new Date()): string {
    return path.join(this.dir, `trace-${now.toISOString().slice(0, 10)}.jsonl`);
  }

  /** 追加一条流水账（开关关闭静默跳过；任何失败只丢本条，永不抛错）。 */
  append(kind: string, summary: string, data?: unknown): void {
    if (!this.traceEnabled()) return;
    try {
      if (!this.dirReady) {
        mkdirSync(this.dir, { recursive: true });
        this.dirReady = true;
      }
      const now = new Date();
      const ts = `${now.toTimeString().slice(0, 8)}.${String(now.getMilliseconds()).padStart(3, '0')}`;
      const entry: Record<string, unknown> = { ts, kind, summary };
      if (data !== undefined) entry.data = compactTraceValue(data);
      appendFileSync(this.filePath(now), `${JSON.stringify(entry)}\n`, 'utf-8');
    } catch {
      // 旁路纪律：流水账失败不影响主流程
    }
  }

  /** 读取最近 n 行（当天文件；没有则回退最近一份）。 */
  tail(n = 50): { path: string; lines: string[] } {
    let file = this.filePath();
    try {
      if (!existsSync(file)) {
        const files = readdirSync(this.dir)
          .filter((name) => name.startsWith('trace-'))
          .sort();
        const latest = files[files.length - 1];
        if (latest === undefined) return { path: file, lines: [] };
        file = path.join(this.dir, latest);
      }
      const lines = readFileSync(file, 'utf-8').trimEnd().split('\n');
      return { path: file, lines: lines.slice(-n) };
    } catch {
      return { path: file, lines: [] };
    }
  }
}
