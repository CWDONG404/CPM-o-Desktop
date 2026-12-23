/**
 * SQLite service（better-sqlite3，WAL，user_version 迁移）。
 *
 * 表：sessions / units / tool_call_log / memory_l1 / memory_l2(+FTS5 虚表) /
 *     rules / todos / cron_jobs / bus_messages / configs / config_history /
 *     metrics_events / executor_runs / wire_events / faces / toolflow_flows /
 *     utterances / trace_spans / dynamic_tool_reviews /
 *     brain_task_events / session_transcript / wire_conversations（v25，见 sqlite-v25-persist.ts）
 */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { Context, Service } from 'cordis';
import { DEFAULT_DB_FILE, MEMORY_DB, SCHEMA_VERSION } from '../constants';
import { officialCanvasTemplateSeedSql } from '../plugins/canvas/official-templates';
import { PROMPT_FRESHNESS_FIELDS, stalePromptReasons, type StalePromptReason } from '@cpmo/protocol';
import { DEFAULT_BRAIN_SYSTEM_PROMPT } from '../plugins/brain/prompts';
import { DEFAULT_DELEGATION_CONTRACT, DEFAULT_TASK_PROMPT } from '../plugins/interaction-bridge/prompts';
import { migrateV25Persist, SCHEMA_V25_PERSIST, v25PersistMissed } from './sqlite-v25-persist';
import { migrateV30ForegroundEvents, v30ForegroundEventsMissed } from './sqlite-v30-foreground-events';
import { migrateV31MemoryWindows, v31MemoryWindowsMissed } from './sqlite-v31-memory-windows';
import { migrateV32ForegroundRetrieval, v32ForegroundRetrievalMissed } from './sqlite-v32-foreground-retrieval';
import { migrateV33Voices, v33VoicesMissed } from './sqlite-v33-voices';
import { migrateV34Photos, v34PhotosMissed } from './sqlite-v34-photos';
import { migrateV35MemoryEvents, v35MemoryEventsMissed } from './sqlite-v35-memory-events';
import { migrateV36UnifiedEvents, v36UnifiedEventsMissed } from './sqlite-v36-unified-events';
import { migrateV37O5V5, v37O5V5Missed } from './sqlite-v37-o5-v5';
import { migrateV29ForegroundMemory, v29ForegroundMemoryMissed } from './sqlite-v29-foreground-memory';

declare module 'cordis' {
  interface Context {
    sqlite: SqliteService;
  }
}

export interface SqliteConfig {
  /** 库文件路径；':memory:' 用于测试。默认 data/harness.db。 */
  path?: string;
}

/**
 * v24 迁移识别旧版 MCP 预置用的「旧聚合网关主机名」清单。
 *
 * 清单本身是**本发行的历史数据**，放在内部专属模块 ./legacy-mcp-gateways 里（模块名运行期拼出，
 * 不走静态解析）：没有那份文件的发行拿到空清单，v24 里与主机名有关的部分**显式短路**
 * ——绝不退化成 `LIKE '%%'`（那会匹配到每一条 server）。
 * 测试用 addLegacyMcpGatewayHost / resetLegacyMcpGatewayHosts 注入自己的示例主机名，
 * 不依赖任何发行自带的值。
 */
const LEGACY_MCP_GATEWAYS_MODULE = ['.', 'legacy-mcp-gateways'].join('/');

/** 只接受字母、数字、`.`、`-`：这些主机名会被拼进 SQL 的 LIKE 字面量里。 */
const LEGACY_HOST_SHAPE = /^[A-Za-z0-9.-]+$/;

function loadLegacyMcpGatewayHosts(): string[] {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const loaded = require(LEGACY_MCP_GATEWAYS_MODULE) as { LEGACY_MCP_GATEWAY_HOSTS?: readonly string[] };
    return [...(loaded.LEGACY_MCP_GATEWAY_HOSTS ?? [])].filter((host) => LEGACY_HOST_SHAPE.test(host));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    // 没有这份文件 = 本发行没预置过聚合网关，属正常形态（v24 对这部分无事可做）
    if (code !== 'MODULE_NOT_FOUND' && code !== 'ERR_MODULE_NOT_FOUND') {
      // eslint-disable-next-line no-console
      console.warn(`[migrate] 旧 MCP 网关清单加载失败（按空清单处理，v24 跳过这部分）：${String(error instanceof Error ? error.message : error)}`);
    }
    return [];
  }
}

const legacyMcpGatewayHosts: string[] = loadLegacyMcpGatewayHosts();

/** 当前生效的旧网关主机名清单（只读快照）。 */
export function legacyMcpGatewayHostsSnapshot(): readonly string[] {
  return [...legacyMcpGatewayHosts];
}

/**
 * 换掉生效的旧网关主机名清单（**仅测试用**）：传数组即用这一组（空数组 = 模拟「没预置过聚合网关」的发行），
 * 传 null 复位成本发行自带的清单。形状不合法的主机名直接拒绝（它们会被拼进 SQL 的 LIKE 字面量）。
 */
export function setLegacyMcpGatewayHostsForTests(hosts: readonly string[] | null): void {
  const next = hosts === null ? loadLegacyMcpGatewayHosts() : [...hosts];
  for (const host of next) {
    if (!LEGACY_HOST_SHAPE.test(host)) throw new Error(`旧 MCP 网关主机名只能用字母、数字、. 和 -：${host}`);
  }
  legacyMcpGatewayHosts.splice(0, legacyMcpGatewayHosts.length, ...next);
}

/**
 * v24：url 指向旧聚合网关的 servers 条目（非对象条目按不匹配处理；CASE 保证 json_extract 只作用于对象）。
 * **清单为空时返回常量 0（谁都不匹配）**，不是空的 LIKE 模式。
 */
function v24LegacyMcpEntry(): string {
  if (legacyMcpGatewayHosts.length === 0) return '0';
  const url = `CASE WHEN item.type = 'object'
           THEN COALESCE(json_extract(item.value, '$.url'), '') ELSE '' END`;
  return `(${legacyMcpGatewayHosts.map((host) => `${url} LIKE '%${host}%'`).join('\n        OR ')})`;
}

/**
 * v1..v23 迁移脚本（下标 = 目标版本 - 1）；导出给迁移单测按版本造旧库。
 * v24 起一律写成守卫式（见下方 GUARDED_MIGRATIONS），不再往数组里追加。
 */
export const MIGRATIONS: readonly string[] = [
  // v1：全部基础表
  `
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    copy_id TEXT NOT NULL DEFAULT '',
    parent_id TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS units (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    input_id TEXT,
    unit_index INTEGER,
    direction TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS tool_call_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT,
    tool_call_id TEXT NOT NULL,
    name TEXT NOT NULL,
    args_raw TEXT NOT NULL DEFAULT '',
    result TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS memory_l1 (
    kind TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (kind, key)
  );

  CREATE TABLE IF NOT EXISTS memory_l2 (
    id TEXT PRIMARY KEY,
    task_id TEXT,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    embedding BLOB,
    created_at INTEGER NOT NULL
  );

  -- FTS5 虚表 stub（BM25；jieba 预分词与 sqlite-vec KNN 后续接入）
  CREATE VIRTUAL TABLE IF NOT EXISTS memory_l2_fts USING fts5(
    title, body, content='memory_l2', content_rowid='rowid'
  );
  CREATE TRIGGER IF NOT EXISTS memory_l2_ai AFTER INSERT ON memory_l2 BEGIN
    INSERT INTO memory_l2_fts(rowid, title, body) VALUES (new.rowid, new.title, new.body);
  END;
  CREATE TRIGGER IF NOT EXISTS memory_l2_ad AFTER DELETE ON memory_l2 BEGIN
    INSERT INTO memory_l2_fts(memory_l2_fts, rowid, title, body) VALUES ('delete', old.rowid, old.title, old.body);
  END;
  CREATE TRIGGER IF NOT EXISTS memory_l2_au AFTER UPDATE ON memory_l2 BEGIN
    INSERT INTO memory_l2_fts(memory_l2_fts, rowid, title, body) VALUES ('delete', old.rowid, old.title, old.body);
    INSERT INTO memory_l2_fts(rowid, title, body) VALUES (new.rowid, new.title, new.body);
  END;

  CREATE TABLE IF NOT EXISTS rules (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    trigger_json TEXT NOT NULL,
    action_json TEXT NOT NULL,
    priority INTEGER NOT NULL DEFAULT 0,
    cooldown_ms INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS todos (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'open',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS cron_jobs (
    id TEXT PRIMARY KEY,
    expr TEXT,
    once_at INTEGER,
    prompt TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    last_run_at INTEGER,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS bus_messages (
    id TEXT PRIMARY KEY,
    topic TEXT NOT NULL,
    priority INTEGER NOT NULL,
    summary TEXT NOT NULL,
    body_ref TEXT,
    source TEXT NOT NULL,
    session_id TEXT,
    session_copy_id TEXT,
    hop INTEGER NOT NULL DEFAULT 0,
    max_hop INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  `,
  // v2：配置中心（architecture.md §10.5：configs + config_history，JSON 值 + 版本历史）
  `
  CREATE TABLE IF NOT EXISTS configs (
    namespace TEXT NOT NULL,
    key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (namespace, key)
  );

  CREATE TABLE IF NOT EXISTS config_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    namespace TEXT NOT NULL,
    key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    version INTEGER NOT NULL,
    changed_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_config_history_ns ON config_history(namespace, changed_at);
  `,
  // v3：监控指标（architecture.md §12.5：metrics_events 环形保留 N 天，实时走 WS）
  `
  CREATE TABLE IF NOT EXISTS metrics_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    kind TEXT NOT NULL,
    session_id TEXT,
    ref_id TEXT,
    value REAL,
    payload TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_metrics_kind_ts ON metrics_events(kind, ts);
  CREATE INDEX IF NOT EXISTS idx_metrics_session_ts ON metrics_events(session_id, ts);
  CREATE INDEX IF NOT EXISTS idx_metrics_ref ON metrics_events(ref_id);
  `,
  // v4：执行器审计（architecture.md §9.5：executor_runs 全程审计——cmd、driver、
  //     workspace、exit code、耗时、截断输出；完整流式输出走 AgentBus 事件）
  `
  CREATE TABLE IF NOT EXISTS executor_runs (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    driver TEXT NOT NULL,
    cmd TEXT NOT NULL,
    cwd TEXT NOT NULL,
    exit_code INTEGER,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    output_head TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_executor_runs_task ON executor_runs(task_id, created_at);
  `,
  // v5：wire-events 台账（借鉴 Go 版服务端 ModelProtocolHistory：有序 wire 账本，
  //     (session_id, generation, ordinal) 为普通索引而非唯一——重连换 generation，
  //     行 append-only；event_json 已摘要化，绝不含原始媒体 base64）
  `
  CREATE TABLE IF NOT EXISTS wire_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    ordinal INTEGER NOT NULL,
    direction TEXT NOT NULL,
    event_type TEXT NOT NULL,
    event_json TEXT NOT NULL,
    unit_index INTEGER,
    committed INTEGER,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_wire_events_order ON wire_events(session_id, generation, ordinal);
  CREATE INDEX IF NOT EXISTS idx_wire_events_type ON wire_events(session_id, event_type);
  `,
  // v6：L2 记忆向量索引（sqlite-vec vec0 虚表；混合搜索的向量路）。
  //     建表维度 384 = 本机默认档 multilingual-e5-small；vec0 建表维度固定——
  //     维度与当前 embedding 模型不符时由 search 插件（SearchCenter.ensureVecDim）
  //     自动 DROP/CREATE 重建并清空旧向量、reindexMissing 定时补齐，不占迁移版本号
  //     （remote bge-m3 = 1024、e5-large = 1024 都走这条路）。
  //     向量已归一化，cosine 距离与 L2 单调一致，显式选 cosine 便于解读。
  `
  CREATE VIRTUAL TABLE IF NOT EXISTS memory_l2_vec USING vec0(
    id TEXT PRIMARY KEY,
    embedding float[384] distance_metric=cosine
  );
  `,
  // v7：FTS5 改存 jieba 预分词文本（unicode61 会把连续汉字并成单 token，中文短语命不中）。
  //     外容表触发器只能写未分词原文，故改为普通 fts5 表 + JS 侧分词写入
  //     （rowid 手工对齐 memory_l2.rowid；memory_l2 为 append-only，无 UPDATE 路径）。
  //     旧表整体重建（历史行本就是未分词的），存量由 search.reindexFts 启动时分词回灌。
  `
  DROP TRIGGER IF EXISTS memory_l2_ai;
  DROP TRIGGER IF EXISTS memory_l2_au;
  DROP TRIGGER IF EXISTS memory_l2_ad;
  DROP TABLE IF EXISTS memory_l2_fts;
  CREATE VIRTUAL TABLE memory_l2_fts USING fts5(title, body);
  CREATE TRIGGER memory_l2_ad AFTER DELETE ON memory_l2 BEGIN
    DELETE FROM memory_l2_fts WHERE rowid = old.rowid;
  END;
  `,
  // v8：人脸 gallery（architecture.md §4 G2 人脸触发：SCRFD 检出 + ArcFace 嵌入，
  //     注册时 1-3 张照片求均值嵌入；embedding 为 float32 LE BLOB，dim 记录维度
  //     便于未来换模型时甄别旧行）。
  `
  CREATE TABLE IF NOT EXISTS faces (
    person_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    embedding BLOB NOT NULL,
    dim INTEGER NOT NULL,
    sample_count INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );
  `,
  // v9：主干接线持久化（interaction-bridge）——
  //     units 增列 lane/interrupted（每 unit 一行：session_id/unit_index/lane/ts/interrupted）；
  //     tool_call_log 增列 duration_ms（o5 tool_call 与 brain 工具执行都落：耗时）；
  //     brain_tasks 新表（委派任务状态落库，重启后可查询历史——不要求重启续跑）。
  `
  ALTER TABLE units ADD COLUMN lane TEXT;
  ALTER TABLE units ADD COLUMN interrupted INTEGER;
  CREATE INDEX IF NOT EXISTS idx_units_session ON units(session_id, unit_index);

  ALTER TABLE tool_call_log ADD COLUMN duration_ms INTEGER;
  CREATE INDEX IF NOT EXISTS idx_tool_call_session ON tool_call_log(session_id, created_at);

  CREATE TABLE IF NOT EXISTS brain_tasks (
    id TEXT PRIMARY KEY,
    session_id TEXT,
    request TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'default',
    status TEXT NOT NULL,
    rounds INTEGER NOT NULL DEFAULT 0,
    result TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_brain_tasks_session ON brain_tasks(session_id, created_at);
  `,
  // v10：toolflow 流定义落库（tech-doc 缺口#3：此前流定义只在内存 Map，重启即失）。
  //      def_json 存整个 ToolFlow 定义（zod 契约在 toolflow 插件）；启动时全量装载注册。
  `
  CREATE TABLE IF NOT EXISTS toolflow_flows (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    entry TEXT NOT NULL,
    def_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  `,
  // v11：对话录音（recording 插件；仿 Go 版服务端 VoiceUtterance）——
  //      utterances 每段一行：用户侧能量 VAD 分段 / 助手侧 spoken turn 聚合；
  //      audio_path 存相对 recordings 根的路径（<sessionId>/<uttId>.wav），
  //      行内绝不落媒体 base64；text_source: model=模型转写 / asr=回填 / none=无文字。
  `
  CREATE TABLE IF NOT EXISTS utterances (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    role TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    audio_path TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL DEFAULT '',
    text_source TEXT NOT NULL DEFAULT 'none',
    unit_from INTEGER,
    unit_to INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_utterances_session ON utterances(session_id, started_at);
  `,
  // v12：端到端回合 trace（turn-trace 插件）——一次交互回合一条 trace：
  //      用户说完（VAD 收段）→ tool_call 检出 → 委派各轮 → 回填 → 首个 speak。
  //      根 span name='turn'（closure 列只在根行有值：五态 completed/interrupted/
  //      flushed/rejected/superseded）；子 span 平铺同 trace_id；attrs 只存小结构 JSON。
  `
  CREATE TABLE IF NOT EXISTS trace_spans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    trace_id TEXT NOT NULL,
    session_id TEXT,
    name TEXT NOT NULL,
    start_ms INTEGER NOT NULL,
    dur_ms INTEGER NOT NULL DEFAULT 0,
    closure TEXT,
    attrs TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_trace_spans_trace ON trace_spans(trace_id);
  CREATE INDEX IF NOT EXISTS idx_trace_spans_root ON trace_spans(name, start_ms);
  `,
  // v13：会话保留标记（pinned）——PUT /sessions/:id/pin 落点；
  //      pinned=1 的会话豁免两处环形清理（wire-ledger 会话数环形、recording 容量
  //      清理），且不占清理名额（豁免会话不挤掉未保留会话的保留窗口）。
  `
  ALTER TABLE sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
  `,
  // v14：动态工具审核决定持久化（tech-doc 缺口#8：此前 approve/reject 只在内存
  //      状态机，重启即回 pending）。decision: approved|disabled；manifest_hash
  //      绑定审核对象——manifest 变更后哈希不匹配则不恢复（须重审）。
  `
  CREATE TABLE IF NOT EXISTS dynamic_tool_reviews (
    name TEXT PRIMARY KEY,
    decision TEXT NOT NULL,
    manifest_hash TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL
  );
  `,
  // v15：对外委派会话（Brain-as-a-Service 会话版）——上下文落库可恢复，
  // 消息只存每轮的 user 请求与 assistant 最终结论（ReAct 内部工具轨不进上下文）。
  `
  CREATE TABLE IF NOT EXISTS brain_api_sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    last_active_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS brain_api_session_messages (
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    task_id TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, seq)
  );
  CREATE INDEX IF NOT EXISTS idx_brain_api_sessions_active ON brain_api_sessions(last_active_at);
  `,
  // v16：记忆命名空间（测试/实验与生产互不污染）——memory_l1/l2 加 namespace 列；
  // 同时重建 memory_l2 撤掉从未写入的死列 embedding（向量真身在 memory_l2_vec，
  // 死列曾导致"embedding 覆盖 0 行"的误诊）。l2 重建保留 rowid（FTS 行以 rowid 对齐）。
  `
  CREATE TABLE memory_l1_v16 (
    namespace TEXT NOT NULL DEFAULT 'default',
    kind TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (namespace, kind, key)
  );
  INSERT INTO memory_l1_v16 (namespace, kind, key, value, updated_at)
    SELECT 'default', kind, key, value, updated_at FROM memory_l1;
  DROP TABLE memory_l1;
  ALTER TABLE memory_l1_v16 RENAME TO memory_l1;

  DROP TRIGGER IF EXISTS memory_l2_ad;
  CREATE TABLE memory_l2_v16 (
    id TEXT PRIMARY KEY,
    namespace TEXT NOT NULL DEFAULT 'default',
    task_id TEXT,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  INSERT INTO memory_l2_v16 (rowid, id, namespace, task_id, kind, title, body, created_at)
    SELECT rowid, id, 'default', task_id, kind, title, body, created_at FROM memory_l2;
  DROP TABLE memory_l2;
  ALTER TABLE memory_l2_v16 RENAME TO memory_l2;
  CREATE TRIGGER memory_l2_ad AFTER DELETE ON memory_l2 BEGIN
    DELETE FROM memory_l2_fts WHERE rowid = old.rowid;
  END;
  CREATE INDEX IF NOT EXISTS idx_memory_l2_ns ON memory_l2(namespace, created_at);
  `,
  // v17：对外委派会话的会话级记忆命名空间（各轮任务继承；空串=走 memory.namespace 配置域）
  `
  ALTER TABLE brain_api_sessions ADD COLUMN memory_namespace TEXT NOT NULL DEFAULT '';
  `,
  // v18：会话标题（有内容即自动起，用户可改）。title_source: auto-user / auto-assistant / user
  `
  ALTER TABLE sessions ADD COLUMN title TEXT NOT NULL DEFAULT '';
  ALTER TABLE sessions ADD COLUMN title_source TEXT NOT NULL DEFAULT '';
  `,
  // v19：回合 trace 与 O5 连接同 trace——trace_id 改为整条 WS 连接共用（取握手 traceparent），
  //      一条连接下多个回合以 turn_id（回合根 span 的 16 hex spanId）区分；子 span 行带同一 turn_id。
  //      旧行 turn_id 为 NULL（当时 trace_id 逐回合唯一，按 trace_id 回读即可）。
  `
  ALTER TABLE trace_spans ADD COLUMN turn_id TEXT;
  CREATE INDEX IF NOT EXISTS idx_trace_spans_turn ON trace_spans(turn_id);
  `,
  // v20：画布收藏模板（canvas 插件）。source_json=渲染源（preset 名或 custom 代码），
  //      data_example_json=收藏时的数据快照（给后台模型当 schema 提示，复用只换数据）。
  `
  CREATE TABLE IF NOT EXISTS canvas_templates (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    source_json TEXT NOT NULL,
    data_example_json TEXT NOT NULL DEFAULT 'null',
    usage_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_canvas_templates_updated ON canvas_templates(updated_at);
  `,
  // v21：画布实例台账（历史会话也能看画布——内存只是活跃工作集，这里是全量事实）+
  //      官方模板种子（只种这一次：INSERT OR IGNORE；之后用户删/改自由，「恢复官方」显式覆盖）。
  `
  CREATE TABLE IF NOT EXISTS canvas_instances (
    canvas_id TEXT PRIMARY KEY,
    session_id TEXT,
    task_id TEXT,
    title TEXT NOT NULL,
    description TEXT,
    template_json TEXT NOT NULL,
    data_json TEXT NOT NULL DEFAULT 'null',
    data_version INTEGER NOT NULL DEFAULT 1,
    interactive INTEGER NOT NULL DEFAULT 1,
    state TEXT NOT NULL DEFAULT 'active',
    last_event_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_canvas_instances_session ON canvas_instances(session_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_canvas_instances_created ON canvas_instances(created_at);
  ${officialCanvasTemplateSeedSql()}
  `,
  // v22：card_event 改为默认关闭。只迁移从未被用户改过的 v1 种子值；
  //      version > 1 代表设置页/API 已显式写入，继续尊重用户选择。
  `
  UPDATE configs
  SET value_json = 'false', updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
  WHERE namespace = 'o5-adapter'
    AND key = 'cardEventEnabled'
    AND value_json = 'true'
    AND version = 1;
  `,
  // v23：内容块存储（大段代码/文件编辑/超长正文的「存储块 + 展示卡」）。
  //      seq 全库单调递增（blk_<seq> 即是人读的编号，也是与工具调用绑定的键）；
  //      tool_call_id 是前台回填挂钩——空表示该块不绑任何前台调用（仅落库）。
  //      独立于 card 通路：show_card 六型契约与既有表一个字不动。
  `
  CREATE TABLE IF NOT EXISTS content_blocks (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    block_id TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    subtitle TEXT,
    language TEXT NOT NULL,
    body TEXT NOT NULL,
    line_count INTEGER NOT NULL DEFAULT 0,
    char_count INTEGER NOT NULL DEFAULT 0,
    truncated INTEGER NOT NULL DEFAULT 0,
    file_path TEXT,
    hunks_json TEXT,
    added_lines INTEGER NOT NULL DEFAULT 0,
    removed_lines INTEGER NOT NULL DEFAULT 0,
    tool_call_id TEXT,
    session_id TEXT,
    task_id TEXT,
    source TEXT NOT NULL DEFAULT 'background',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_content_blocks_session ON content_blocks(session_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_content_blocks_task ON content_blocks(task_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_content_blocks_tool_call ON content_blocks(tool_call_id);
  `,
];

/** SQL 字符串字面量（单引号转义）。 */
function sqlString(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

/**
 * 配置默认值换新：只改从未被用户改过的种子行（version = 1，与 v22 同口径）；
 * version > 1 = 设置页 / API 显式写过，一律尊重用户（哪怕内容和旧默认一样）。
 */
function seededConfigDefaultSql(namespace: string, key: string, value: unknown): string {
  return `
  UPDATE configs
  SET value_json = ${sqlString(JSON.stringify(value))}, updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
  WHERE namespace = ${sqlString(namespace)} AND key = ${sqlString(key)} AND version = 1;
  `;
}

/**
 * v26（后台主动性线）：后台默认提示词重写（修正过时的工具分工、澄清策略改为「先按合理假设出答案再邀请纠正」、
 * 主动调度）。只换 version=1 的种子行——用户本机库里改过（version>1）的提示词不动，需要的话在设置页手动「恢复默认」。
 */
function promptDefaultsV26Sql(): string {
  return seededConfigDefaultSql('brain', 'systemPrompt', DEFAULT_BRAIN_SYSTEM_PROMPT);
}

/**
 * 等别的连接释放写锁的上限（ms）。迁移段一律 BEGIN IMMEDIATE：开头就排队拿写锁（拿不到按这个上限等），
 * 不会像默认的 DEFERRED 事务那样读到一半才去升级写锁、撞上别人刚提交的写入就立刻 SQLITE_BUSY 失败。
 */
export const SQLITE_BUSY_TIMEOUT_MS = 5_000;

/** 库打不开的原因分类（报错要如实说是锁冲突、磁盘还是权限，而不是一律「检查目录权限与磁盘空间」）。 */
export type SqliteOpenFailureKind = 'locked' | 'disk-full' | 'readonly-fs' | 'permission' | 'cantopen' | 'corrupt' | 'io' | 'unknown';

export function classifySqliteOpenError(error: unknown): SqliteOpenFailureKind {
  const code = String((error as { code?: unknown } | null | undefined)?.code ?? '');
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (/^SQLITE_(BUSY|LOCKED)/.test(code) || /database (table )?is locked/i.test(message)) return 'locked';
  if (code === 'SQLITE_FULL' || code === 'ENOSPC' || code === 'EDQUOT' || /disk is full|no space left/i.test(message)) return 'disk-full';
  if (code === 'EROFS' || /read-only file system/i.test(message)) return 'readonly-fs';
  if (code === 'EACCES' || code === 'EPERM' || code === 'SQLITE_PERM' || code.startsWith('SQLITE_READONLY') || /permission denied|readonly database|operation not permitted/i.test(message)) {
    return 'permission';
  }
  if (code.startsWith('SQLITE_CANTOPEN') || code === 'ENOTDIR' || code === 'EISDIR' || /unable to open database file/i.test(message)) return 'cantopen';
  if (code.startsWith('SQLITE_CORRUPT') || code === 'SQLITE_NOTADB' || /malformed|not a database/i.test(message)) return 'corrupt';
  if (code.startsWith('SQLITE_IOERR') || code === 'EIO') return 'io';
  return 'unknown';
}

/** 库打不开时给人看的说明（按原因分开说，附原始错误）。 */
export function describeSqliteOpenError(error: unknown, file: string): string {
  const detail = error instanceof Error ? error.message : String(error ?? '');
  switch (classifySqliteOpenError(error)) {
    case 'locked':
      return `数据库被别的进程占着写锁：${file}（等了 ${SQLITE_BUSY_TIMEOUT_MS / 1000} 秒仍拿不到）——确认没有另一个 CPM-o Desktop（桌面端 / 开发服务 / 沙盒）或别的程序正在写这个库，关掉后重试。原始错误：${detail}`;
    case 'disk-full':
      return `磁盘空间不足，数据库写不进去：${file}——清理库文件所在的磁盘后重试。原始错误：${detail}`;
    case 'readonly-fs':
      return `数据库所在的文件系统是只读的：${file}——把数据目录（CPM_DATA_DIR / CPM_DB_FILE）换到可写的位置。原始错误：${detail}`;
    case 'permission':
      return `没有权限读写数据库：${file}——检查库文件（含同名 -wal / -shm）和所在目录的属主与权限，当前用户要能读写。原始错误：${detail}`;
    case 'cantopen':
      return `数据库文件打不开：${file}——路径不存在、是个目录，或所在目录不可访问（检查 CPM_DB_FILE / CPM_DATA_DIR）。原始错误：${detail}`;
    case 'corrupt':
      return `数据库文件已损坏或不是 SQLite 库：${file}——先备份这个文件，再从备份恢复或换一个新的库路径。原始错误：${detail}`;
    case 'io':
      return `读写数据库时发生磁盘 I/O 错误：${file}——检查磁盘健康与可用空间。原始错误：${detail}`;
    default:
      return `数据库无法打开：${file}（${detail || '未知原因'}）`;
  }
}

/** 最近一次 SqliteService 打开失败（Cordis 只记日志不上抛插件装载异常：调用方据此给出真实原因）。 */
let lastOpenFailure: { file: string; error: unknown } | undefined;

/** 最近一次库打开失败的路径与原始错误（成功打开后清空）。 */
export function sqliteOpenFailure(): { file: string; error: unknown } | undefined {
  return lastOpenFailure;
}

/** 表是否存在（守卫式迁移对「残缺旧库」——测试构造的半截库、被裁剪过的库——逐表判在，缺表不卡启动）。 */
function hasTable(db: Database.Database, table: string): boolean {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) !== undefined;
}

/** v24：mcp.servers 里指向旧聚合网关的条目判定（json_valid / 数组判型在前，脏值不参与）。 */
function v24HasLegacyEntry(): string {
  return `CASE
          WHEN NOT json_valid(value_json) THEN 0
          WHEN json_type(value_json) <> 'array' THEN 0
          ELSE EXISTS (SELECT 1 FROM json_each(configs.value_json) AS item WHERE ${v24LegacyMcpEntry()})
        END`;
}

/** 迁移期的说明日志（启动日志里能看到迁移对用户配置做了什么；测试可替换）。 */
export const migrationLog = {
  info: (line: string): void => {
    // eslint-disable-next-line no-console
    console.info(line);
  },
};

/** v24：一条 servers 值里指向旧网关的条目（名字 + 是否启用），给日志用。 */
function v24LegacyEntries(db: Database.Database, versionCondition: string): Array<{ name: string; enabled: boolean }> {
  const rows = db
    .prepare(
      `SELECT json_extract(item.value, '$.name') AS name, json_extract(item.value, '$.enabled') AS enabled
       FROM configs, json_each(configs.value_json) AS item
       WHERE configs.namespace = 'mcp' AND configs.key = 'servers' AND configs.${versionCondition}
         AND ${v24HasLegacyEntry()} AND ${v24LegacyMcpEntry()}
       ORDER BY item.key`,
    )
    .all() as Array<{ name: unknown; enabled: unknown }>;
  return rows.map((row) => ({ name: typeof row.name === 'string' && row.name !== '' ? row.name : '（未命名）', enabled: row.enabled !== 0 && row.enabled !== false }));
}

/**
 * v24（内部工具清理线）：MCP 预置收敛为只种 stdio 型 browser（内部聚合网关的 12 路 HTTP 预置下线），
 * mcp.apiKey 改为通用 Bearer Token。原是 MIGRATIONS 末项，改为守卫式以便给漏跑的库补跑（见 v24Missed）。
 * ① servers 从未改过的种子行（version=1）删除——启动时 seedDefaults 按新默认重种；
 * ② 用户改过的 servers（version>1）只剔除 url 指向旧网关的条目后写回（其余条目、顺序不动），版本号 +1 并记一条
 *    config_history——设置页的历史抽屉看得到这次变化；
 * ③ 旧 mcp.apiKey 存的是旧网关的密钥：新语义下它会发给用户自加的任意 HTTP server，当前值连同历史原文删除。
 * 每一步都打一条 info 日志（被剔除的 server 名字与数量；密钥只说删了，不打印值）。
 * 值不是合法 JSON 数组的行原样跳过（CASE 保证求值顺序）——脏数据不能让迁移失败拦住启动。
 */
function migrateV24McpPresets(db: Database.Database): void {
  if (!hasTable(db, 'configs')) return;
  // 本发行没预置过聚合网关（清单为空）：库里不可能有这些条目，整条迁移显式短路——
  // 既不扫表，也不会因为空清单把 LIKE 退化成匹配全部
  if (legacyMcpGatewayHosts.length === 0) return;
  const seeded = v24LegacyEntries(db, 'version = 1');
  if (seeded.length > 0) {
    migrationLog.info(
      `[migrate] v24：mcp.servers 是从未改过的旧版种子，按新默认重种（只留 browser），下线旧聚合网关（${legacyMcpGatewayHosts.join('、')}）预置 ${seeded.length} 路：${seeded.map((item) => item.name).join('、')}`,
    );
  }
  db.exec(`DELETE FROM configs WHERE namespace = 'mcp' AND key = 'servers' AND version = 1;`);
  const removed = v24LegacyEntries(db, 'version > 1');
  const previous = db.prepare(`SELECT version FROM configs WHERE namespace = 'mcp' AND key = 'servers'`).get() as { version: number } | undefined;
  const now = Date.now();
  const changed = db
    .prepare(
      `UPDATE configs
       SET value_json = (
             SELECT json_group_array(item.value ORDER BY item.key)
             FROM json_each(configs.value_json) AS item
             WHERE NOT (${v24LegacyMcpEntry()})
           ),
           version = version + 1,
           updated_at = ?
       WHERE namespace = 'mcp' AND key = 'servers' AND version > 1
         AND ${v24HasLegacyEntry()}`,
    )
    .run(now).changes;
  if (changed > 0) {
    if (hasTable(db, 'config_history')) {
      db.prepare(
        `INSERT INTO config_history (namespace, key, value_json, version, changed_at)
         SELECT namespace, key, value_json, version, ? FROM configs WHERE namespace = 'mcp' AND key = 'servers'`,
      ).run(now);
    }
    const enabled = removed.filter((item) => item.enabled).length;
    migrationLog.info(
      `[migrate] v24：mcp.servers 剔除 ${removed.length} 路指向旧聚合网关（${legacyMcpGatewayHosts.join('、')}）的 MCP server` +
        `（其中 ${enabled} 路处于启用状态）：${removed.map((item) => item.name).join('、')}；` +
        `版本号 ${previous?.version ?? '?'} → ${(previous?.version ?? 0) + 1}，已记入配置历史（设置页「历史」可查）`,
    );
  }
  const apiKeys = db.prepare(`DELETE FROM configs WHERE namespace = 'mcp' AND key = 'apiKey'`).run().changes;
  if (hasTable(db, 'config_history')) {
    db.exec(`DELETE FROM config_history WHERE namespace = 'mcp' AND key = 'apiKey';`);
  }
  if (apiKeys > 0) {
    migrationLog.info('[migrate] v24：已删除旧网关密钥 mcp.apiKey（含历史原文；新语义下它会被发给任意 HTTP MCP server）');
  }
}

/**
 * v24 补跑判定（user_version 已 ≥ 24 却从没跑过 v24：只跑过主动性线 / 持久化线分支的开发库，版本号被它们的
 * v26 / v25 先占了）：mcp.servers 的**种子行**（version=1）里还有指向旧网关的条目。跑过 v24 的库种子行已删掉、
 * 按新默认（只有 browser）重种，之后用户自己加的条目会把行版本号推到 >1——所以这个判定不会误伤跑过 v24 的库。
 * 漏判：漏跑的库里 servers 已被用户改过（version>1）时判不出来，旧网关条目与旧 mcp.apiKey 会留着。
 */
function v24Missed(db: Database.Database): boolean {
  if (!hasTable(db, 'configs')) return false;
  if (legacyMcpGatewayHosts.length === 0) return false;
  return (
    db
      .prepare(`SELECT 1 FROM configs WHERE namespace = 'mcp' AND key = 'servers' AND version = 1 AND ${v24HasLegacyEntry()}`)
      .get() !== undefined
  );
}

/** v26（后台主动性线）：后台默认提示词换新（只换从未被用户改过的种子行，见 promptDefaultsV26Sql）。 */
function migrateV26PromptDefaults(db: Database.Database): void {
  if (hasTable(db, 'configs')) db.exec(promptDefaultsV26Sql());
}

/**
 * v27（审查 / 真实模型冒烟修复）：后台默认提示词再换新——结论口播化（第一句直接回答、≤3 句、不用 Markdown /
 * 链接 / emoji，细节放 publish_content_block）、澄清口径收窄（只读查询先按默认值查，只有关键参数没有合理默认值
 * 或花钱 / 对外发消息 / 删改数据时才问，相关缺失项合成一个问题、给 2–4 个选项）、编排协议的拆分门槛写明。
 * 与 v26 同口径：只换从未被用户改过（version=1）的种子行。
 */
function migrateV27PromptDefaults(db: Database.Database): void {
  if (hasTable(db, 'configs')) db.exec(seededConfigDefaultSql('brain', 'systemPrompt', DEFAULT_BRAIN_SYSTEM_PROMPT));
}

/** v28：三段提示词的当前默认值（命中过期规则时换成它）。 */
const V28_PROMPT_DEFAULTS: Readonly<Record<string, string>> = {
  'brain.systemPrompt': DEFAULT_BRAIN_SYSTEM_PROMPT,
  'interaction.taskPrompt': DEFAULT_TASK_PROMPT,
  'interaction.delegationContract': DEFAULT_DELEGATION_CONTRACT,
};

/** 过期原因的一句话（迁移日志用；只说原因，不打印提示词原文）。 */
function describeStaleReasons(reasons: readonly StalePromptReason[]): string {
  return reasons
    .map((reason) =>
      reason.kind === 'runtime-context'
        ? '写死了会话运行时上下文'
        : reason.kind === 'retired-tool'
          ? `引用已下线工具 ${reason.tools.join('、')}`
          : reason.rules
              .map((rule) => (rule === 'legacy-default' ? '是旧版默认原文' : rule === 'delegate-all-facts' ? '沿用旧规则「客观事实一律委派后台」' : '沿用旧规则「取当前时间用 cron_schedule」'))
              .join('、'),
    )
    .join('、');
}

/**
 * v28（路由线 / 用户要求「三段提示词都改为覆盖的版本」）：brain.systemPrompt / interaction.taskPrompt /
 * interaction.delegationContract 三段，库里的值（不论 version 是几）只要命中过期规则就换成当前默认值。
 * 过期规则与就绪体检 prompt-freshness 同源（@cpmo/protocol stalePromptReasons，不另抄一份）：写死了
 * [会话运行时上下文]（session_id=sess_ / current_time_iso=）、引用了已下线工具（serp_search 等；启动期拿不到工具表，
 * 按空表判——已下线工具名被同名 MCP 工具重新占用这种极少见的情况也会换，旧值照样可恢复）、沿用了旧版规则或就是
 * 历史上某个默认文本（空白归一后逐字相同）。
 * - 换新：value 写当前默认值、version +1，config_history 记一条新值；旧值若还没在历史里（种子行、或绕过配置中心写进来的）
 *   先补记一条旧值——设置页「历史」里都能找回来、一键恢复；
 * - 不动：真正自定义过且不命中规则的值；等于当前默认值的；不是字符串的脏值；配置文件提供的值（文件层不在库里，迁移不碰文件；
 *   文件里的过期值由体检提醒，去文件里改）；
 * - 打一条 info 日志，列出换了哪些键、版本号与原因（不打印提示词原文）。
 */
function migrateV28StalePrompts(db: Database.Database): void {
  if (!hasTable(db, 'configs')) return;
  const history = hasTable(db, 'config_history');
  const replaced: string[] = [];
  const now = Date.now();
  for (const { namespace, key } of PROMPT_FRESHNESS_FIELDS) {
    const field = `${namespace}.${key}`;
    const fresh = V28_PROMPT_DEFAULTS[field];
    if (fresh === undefined) continue;
    const row = db.prepare('SELECT value_json, version, updated_at FROM configs WHERE namespace = ? AND key = ?').get(namespace, key) as
      | { value_json: string; version: number; updated_at: number }
      | undefined;
    if (row === undefined) continue;
    let value: unknown;
    try {
      value = JSON.parse(row.value_json);
    } catch {
      continue; // 脏数据不拦启动
    }
    if (typeof value !== 'string' || value === fresh) continue;
    const reasons = stalePromptReasons(value, new Set(), field);
    if (reasons.length === 0) continue;
    if (history) {
      const kept = db
        .prepare('SELECT 1 FROM config_history WHERE namespace = ? AND key = ? AND version = ? AND value_json = ?')
        .get(namespace, key, row.version, row.value_json);
      if (kept === undefined) {
        db.prepare('INSERT INTO config_history (namespace, key, value_json, version, changed_at) VALUES (?, ?, ?, ?, ?)').run(
          namespace,
          key,
          row.value_json,
          row.version,
          Math.min(row.updated_at, now),
        );
      }
    }
    const version = row.version + 1;
    const freshJson = JSON.stringify(fresh);
    db.prepare('UPDATE configs SET value_json = ?, version = ?, updated_at = ? WHERE namespace = ? AND key = ?').run(freshJson, version, now, namespace, key);
    if (history) {
      db.prepare('INSERT INTO config_history (namespace, key, value_json, version, changed_at) VALUES (?, ?, ?, ?, ?)').run(namespace, key, freshJson, version, now);
    }
    replaced.push(`${field}（版本 ${row.version} → ${version}；${describeStaleReasons(reasons)}）`);
  }
  if (replaced.length > 0) {
    migrationLog.info(
      `[migrate] v28：${replaced.length} 段过期提示词换成当前默认值（旧值留在配置历史里，设置页「历史」可恢复）：${replaced.join('；')}`,
    );
  }
}

/** 守卫式迁移段。 */
interface GuardedMigration {
  version: number;
  /** 段内一律幂等（IF NOT EXISTS / 列存在判断 / 只改种子行），可能在库已高于本版本时被补跑。 */
  up: (db: Database.Database) => void;
  /**
   * 补跑判定（可选）：迁移前 user_version 已 ≥ version，但按库内实际状态看这段从没跑过——并行开发线各占版本号，
   * 只跑过某条线分支的库会带着更高的号漏掉别的线的低号段。只给判得准的段写。
   */
  missed?: (db: Database.Database) => boolean;
}

/**
 * v24 起的守卫式迁移：多条开发线并行各占一个版本号——每段看「迁移前 user_version < N」，或 missed 判定它漏跑过；
 * 段内一律幂等，按版本号升序执行、与合并顺序无关；缺号（其他线的版本尚未合入）直接跳过。
 * 全部执行完 user_version = max(当前, SCHEMA_VERSION)。
 * brain_tasks.cancel_reason（打断中止线）不占版本号：每次启动按列存在性补列（migrate 末尾）。
 */
const GUARDED_MIGRATIONS: readonly GuardedMigration[] = [
  { version: 24, up: migrateV24McpPresets, missed: v24Missed },
  { version: SCHEMA_V25_PERSIST, up: migrateV25Persist, missed: v25PersistMissed },
  { version: 26, up: migrateV26PromptDefaults },
  { version: 27, up: migrateV27PromptDefaults },
  { version: 28, up: migrateV28StalePrompts },
  { version: 29, up: migrateV29ForegroundMemory, missed: v29ForegroundMemoryMissed },
  { version: 30, up: migrateV30ForegroundEvents, missed: v30ForegroundEventsMissed },
  { version: 31, up: migrateV31MemoryWindows, missed: v31MemoryWindowsMissed },
  { version: 32, up: migrateV32ForegroundRetrieval, missed: v32ForegroundRetrievalMissed },
  { version: 33, up: migrateV33Voices, missed: v33VoicesMissed },
  { version: 34, up: migrateV34Photos, missed: v34PhotosMissed },
  { version: 35, up: migrateV35MemoryEvents, missed: v35MemoryEventsMissed },
  { version: 36, up: migrateV36UnifiedEvents, missed: v36UnifiedEventsMissed },
  { version: 37, up: (db) => migrateV37O5V5(db, (line) => migrationLog.info(line)), missed: v37O5V5Missed },
];

export class SqliteService extends Service {
  readonly db: Database.Database;

  constructor(ctx: Context, config: SqliteConfig = {}) {
    super(ctx, 'sqlite', true);
    const file = config.path ?? DEFAULT_DB_FILE;
    let db: Database.Database | undefined;
    try {
      if (file !== MEMORY_DB) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
      }
      db = new Database(file, { timeout: SQLITE_BUSY_TIMEOUT_MS });
      this.db = db;
      db.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
      // sqlite-vec 扩展（vec0 虚表/KNN）必须在迁移前装载（v6 建 memory_l2_vec 依赖它）
      sqliteVec.load(db);
      db.pragma('journal_mode = WAL');
      db.pragma('foreign_keys = ON');
      this.migrate();
    } catch (error) {
      // 记下真实原因（锁冲突 / 磁盘 / 权限 / 损坏…），admin-server 据此报人话；半开的连接关掉，别占着文件
      lastOpenFailure = { file, error };
      try {
        db?.close();
      } catch {
        // 关不掉就算了
      }
      throw error;
    }
    lastOpenFailure = undefined;
    // 关库挪到所有插件卸载之后。Cordis 按装载顺序卸载：sqlite 最先装载、最先卸载，它的服务一撤，依赖它的插件
    // 才随之卸载——转写残段收束、录音收段、wire 媒体桶冲刷都在那一刻落库。在这里立刻关库会让这些收尾写入全部落空，
    // 所以推迟到本轮卸载的同步部分跑完之后再关；createApp().stop() 则先按逆序卸完插件，最后直接 close()。
    ctx.on('dispose', () => {
      setImmediate(() => this.close());
    });
  }

  /** 关库（幂等；已关闭时什么都不做）。 */
  close(): void {
    if (this.db.open) this.db.close();
  }

  /** PRAGMA user_version 增量迁移：v1..v23 数组按序；v24 起守卫式（见 GUARDED_MIGRATIONS）。 */
  private migrate(): void {
    const userVersion = (): number => Number(this.db.pragma('user_version', { simple: true }));
    const current = userVersion();
    for (let version = current; version < SCHEMA_VERSION; version++) {
      const sql = MIGRATIONS[version];
      if (sql === undefined) break;
      this.db
        .transaction(() => {
          this.db.exec(sql);
          this.db.pragma(`user_version = ${version + 1}`);
        })
        .immediate();
    }
    // ── v24 起守卫式：迁移前版本 < N 或判定漏跑过的段按版本号升序执行 ──
    const base = userVersion();
    for (const step of [...GUARDED_MIGRATIONS].sort((a, b) => a.version - b.version)) {
      if (step.version > SCHEMA_VERSION) continue;
      if (base >= step.version && step.missed?.(this.db) !== true) continue;
      // IMMEDIATE：开头就拿写锁（别的进程持写锁时按 busy_timeout 排队），不在读到一半时才升级、撞上别人的提交就失败
      this.db
        .transaction(() => {
          step.up(this.db);
          if (userVersion() < step.version) this.db.pragma(`user_version = ${step.version}`);
        })
        .immediate();
    }
    if (userVersion() < SCHEMA_VERSION) this.db.pragma(`user_version = ${SCHEMA_VERSION}`);
    // 打断中止线：brain_tasks.cancel_reason（任务停止原因：user_stop/voice/session_end/model_abort/timeout/restart）。
    // 按列存在性幂等补列、不占 user_version 序号——与并行开发线的版本号任意顺序合并都成立。
    this.ensureColumn('brain_tasks', 'cancel_reason', 'TEXT');
    // 编排线：brain_tasks.parent_task_id（run_subtask 派出的子任务所属的父任务；顶层任务为 NULL）。
    // 同样按列存在性幂等补列、不占 user_version 序号；重启收口时子任务与父任务走同一条 UPDATE。
    this.ensureColumn('brain_tasks', 'parent_task_id', 'TEXT');
    // 定时执行线：brain_tasks.origin（任务来源 JSON，定时任务到点发起的 = {"kind":"cron","jobId":"..."}；前台 / 对外接口委派为 NULL）。
    // 同样按列存在性幂等补列、不占 user_version 序号。
    this.ensureColumn('brain_tasks', 'origin', 'TEXT');
    // 集成线：tool_call_log.close_kind（这次调用对 O5 的送达方式：管道台账闭合方式 result / ignore / cancel_notice /
    // aborted / session_gone，推送没发出去记 undelivered，后台任务自己的调用记 background；老库行为 NULL）。
    // 训练数据导出据此只给真送达的回填落 tool_response 段；同样按列存在性幂等补列、不占 user_version 序号。
    this.ensureColumn('tool_call_log', 'close_kind', 'TEXT');
    // 录音线：utterances.turn（助手段所属的口播回合号 = 交互桥 assistantTurn；一个 spoken turn 一行，回合中用户开口切成
    // 前后两行、回合号相同；用户段与老库行为 NULL）。回放按它合并比按 unit 连续更准；同样按列存在性幂等补列、不占 user_version 序号。
    this.ensureColumn('utterances', 'turn', 'INTEGER');
    // 会话切换线（session-rotation）：一个 core 会话可承载多「代」O5 连接（切换一次代次 +1，首代 = 1）。
    // units / utterances / session_transcript 补 generation 列记录每行属于哪一代；全局 unit 号跨代单调，所以老的 unit_index 语义不变。
    // 同样按列存在性幂等补列、不占 user_version 序号（并行开发线各占版本号，列补齐与合并顺序无关）。
    this.ensureColumn('units', 'generation', 'INTEGER NOT NULL DEFAULT 1');
    this.ensureColumn('utterances', 'generation', 'INTEGER NOT NULL DEFAULT 1');
    this.ensureColumn('session_transcript', 'generation', 'INTEGER NOT NULL DEFAULT 1');
    // 切换记录表：每次切换（成功或失败）一行，带入新一代 init 的记忆全文与事件选择 trace（REST / 回放页「切换记录」）。
    // CREATE IF NOT EXISTS 幂等、不占版本号，与 ensureColumn 同口径。
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS session_rotations (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        from_generation INTEGER NOT NULL,
        to_generation INTEGER NOT NULL,
        trigger TEXT NOT NULL,
        strategy TEXT NOT NULL,
        outcome TEXT NOT NULL,
        ratio_at_trigger REAL NOT NULL,
        tokens_est_at_trigger INTEGER NOT NULL,
        context_tokens INTEGER NOT NULL,
        cut_ts INTEGER NOT NULL,
        cut_unit_index INTEGER NOT NULL,
        memory_text TEXT NOT NULL DEFAULT '',
        delta_text TEXT NOT NULL DEFAULT '',
        tasks_text TEXT NOT NULL DEFAULT '',
        carryover_text TEXT NOT NULL DEFAULT '',
        memory_chars INTEGER NOT NULL DEFAULT 0,
        delta_chars INTEGER NOT NULL DEFAULT 0,
        compress_ms INTEGER NOT NULL DEFAULT 0,
        cutover_ms INTEGER NOT NULL DEFAULT 0,
        model TEXT NOT NULL DEFAULT '',
        transcript_missing INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        trace TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_session_rotations_session ON session_rotations(session_id, created_at);
    `);
    // 会话分组 / 归档线（侧栏对话管理）：sessions.group_id（所属分组；NULL = 虚拟的默认分组）、
    // sessions.archived_at（归档时间；NULL = 未归档——只是从侧栏主列表收起，不动保留 / 清理口径、不动 updated_at），
    // 用户自建分组表 session_groups。同样按列存在性补列 + CREATE IF NOT EXISTS、不占 user_version 序号
    // （并行开发线各占版本号会撞，列补齐与合并顺序无关）。
    this.ensureColumn('sessions', 'group_id', 'TEXT');
    this.ensureColumn('sessions', 'archived_at', 'INTEGER');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS session_groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    if (this.hasColumn('sessions', 'group_id')) {
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_group ON sessions(group_id)');
    }
    // 终态淘汰线：父任务移出内存台账后，任务详情的子任务面板按 parent_task_id 翻库（GET /tasks?parentTaskId=）。
    // 部分索引只收子任务行（顶层任务 parent_task_id 为 NULL，不进索引）；IF NOT EXISTS 幂等、不占 user_version 序号。
    if (this.hasColumn('brain_tasks', 'parent_task_id')) {
      this.db.exec(
        'CREATE INDEX IF NOT EXISTS idx_brain_tasks_parent ON brain_tasks(parent_task_id, created_at) WHERE parent_task_id IS NOT NULL',
      );
    }
    // 任务页「加载更早的任务」：不带过滤的翻库（GET /tasks?before=&beforeId=&limit=，created_at 新→旧、同刻 id 大→小）走索引，
    // 不再整表扫描再排序——20 万行时一页要上百毫秒、同步压在主线程上；启动回灌最近 200 条同样受益。IF NOT EXISTS 幂等、不占 user_version 序号。
    if (this.hasColumn('brain_tasks', 'created_at')) {
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_brain_tasks_created ON brain_tasks(created_at, id)');
    }
  }

  /** 表存在且有该列。 */
  private hasColumn(table: string, column: string): boolean {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    return columns.some((item) => item.name === column);
  }

  /** 表存在且缺该列时补列（幂等；表不存在静默跳过）。 */
  private ensureColumn(table: string, column: string, type: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (columns.length === 0 || columns.some((item) => item.name === column)) return;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}

export default SqliteService;
