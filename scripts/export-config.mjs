#!/usr/bin/env node
/**
 * 把 SQLite 配置库（configs 表 = 设置页写入层）导出成可直接落盘的配置文件模板。
 *
 *   node scripts/export-config.mjs --db <sqlite> [--out <file>] [--all | --non-default] [--include-secrets]
 *                                  [--exclude <ns.key|ns>]… [--set <ns.key>=<json值>]…
 *
 * - 默认口径 = 用户真正改过的键：configs.version > 1（seedDefaults 落种子是 version=1，任何 set/update 都会递增）
 *   且当前值 ≠ 代码默认值——早年落库、后来代码默认已变的陈旧种子值不导出；
 *   --non-default 旧口径（只要与默认值不同，含陈旧种子）；--all 全部非锁定键（锁定项 / 未注册的旧键永不导出）；
 * - 发布前微调：--exclude 去掉某键（或整组 ns），--set 覆盖 / 追加某键（值按 JSON 解析，失败按字符串；
 *   --set 的值同样过脱敏，要保留密钥用 --include-secrets），两者都可重复，目标必须是已注册的非锁定键；
 * - 默认脱敏（与 GET /api/v1/config/export 同一套 redactConfigTree 规则），脱敏位置与提示打到 stderr（不打印值）；
 * - --include-secrets：保留明文密钥，必须配 --out，输出文件 chmod 600，stderr 醒目告警；
 * - 源库只读：readonly 打开 → backup() 拷到临时目录 → 读拷贝，用完即删，绝不写源库；
 * - 注册表（ns / 键 / 默认值 / secret / locked）照 dump-config-reference.mjs：子进程用内存库 + 不存在的配置文件
 *   起 core 拿 ConfigRegistry（原生模块退出期可能把子进程打成 134，以注册表产物写成为成功判据）；
 * - 输出：namespace 字典序、键按注册表顺序；根上 $comment / $redacted / $warnings 为说明项（配置文件层加载时忽略）。
 *
 * 需要先 pnpm -r build（读 packages/core/dist）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const selfPath = fileURLToPath(import.meta.url);
const coreDist = path.join(repoRoot, 'packages', 'core', 'dist');

// ─── 子进程：只负责吐注册表（内存库，不碰任何真实库 / 配置文件） ───────────
if (process.env.CPM_EXPORT_CONFIG_CHILD === '1') {
  const out = process.env.CPM_EXPORT_REGISTRY_OUT;
  const core = await import(pathToFileURL(path.join(coreDist, 'index.js')).href);
  const workspacesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-export-config-registry-'));
  try {
    const app = await core.createApp({
      dbPath: ':memory:',
      workspacesRoot,
      configFile: path.join(workspacesRoot, 'no-such-config.json'),
    });
    const specs = app.ctx.configRegistry.list().map((spec) => ({
      namespace: spec.namespace,
      fields: Object.keys(spec.schema.shape).map((key) => ({
        key,
        defaultValue: spec.defaults[key],
        ...(spec.uiHints[key]?.tier === 'locked' ? { locked: true } : {}),
        ...(spec.uiHints[key]?.secret === true ? { secret: true } : {}),
      })),
    }));
    fs.writeFileSync(out, JSON.stringify(specs));
  } finally {
    fs.rmSync(workspacesRoot, { recursive: true, force: true });
    // 不走 app.stop()：感知 / ASR 等原生模块在退出期 dispose 会抛 Napi 异常；注册表已落盘，直接退出
    process.exit(0);
  }
}

// ─── 父进程 ─────────────────────────────────────────────────
const USAGE =
  '用法: node scripts/export-config.mjs --db <sqlite> [--out <file>] [--all | --non-default] [--include-secrets] [--exclude <ns.key|ns>]… [--set <ns.key>=<json值>]…';

function die(message, code = 1) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const options = { db: undefined, out: undefined, mode: 'changed', includeSecrets: false, exclude: [], set: [] };
  const valueOf = (arg, index) => {
    const value = argv[index];
    if (value === undefined || value.startsWith('--')) die(`${arg} 缺参数值\n${USAGE}`, 2);
    return value;
  };
  let modeFlag;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    switch (arg) {
      case '--db':
      case '--out':
        options[arg.slice(2)] = valueOf(arg, ++index);
        break;
      case '--exclude':
        options.exclude.push(valueOf(arg, ++index).trim());
        break;
      case '--set':
        options.set.push(valueOf(arg, ++index));
        break;
      case '--all':
      case '--non-default':
        if (modeFlag !== undefined && modeFlag !== arg) die(`${modeFlag} 与 ${arg} 只能二选一\n${USAGE}`, 2);
        modeFlag = arg;
        options.mode = arg === '--all' ? 'all' : 'non-default';
        break;
      case '--include-secrets':
        options.includeSecrets = true;
        break;
      case '-h':
      case '--help':
        process.stdout.write(`${USAGE}\n`);
        process.exit(0);
        break;
      default:
        die(`未知参数：${arg}\n${USAGE}`, 2);
    }
  }
  if (options.db === undefined) die(USAGE, 2);
  // 明文密钥绝不进终端：--include-secrets 必须落文件
  if (options.includeSecrets && options.out === undefined) die('--include-secrets 必须配 --out <file>（不往终端打印明文密钥）', 2);
  return options;
}

/** 子进程取注册表（ns / 键 / 默认值 / secret / locked）。 */
function loadRegistry(tmpDir) {
  const registryFile = path.join(tmpDir, 'registry.json');
  const child = spawnSync(process.execPath, [selfPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
    // 只读注册表：语音转写本机模型的自动下载一律关掉
    env: { ...process.env, CPM_EXPORT_CONFIG_CHILD: '1', CPM_EXPORT_REGISTRY_OUT: registryFile, CPM_ASR_AUTO_DOWNLOAD: '0' },
    maxBuffer: 64 * 1024 * 1024,
  });
  if (!fs.existsSync(registryFile)) {
    const stderr = String(child.stderr ?? '')
      .split('\n')
      .filter((line) => !line.includes('is not registered') && !/^\s+at /.test(line))
      .join('\n');
    die(`${stderr}\n读取配置注册表失败（子进程退出码 ${child.status ?? child.signal}）；先 pnpm -r build？`);
  }
  return JSON.parse(fs.readFileSync(registryFile, 'utf8'));
}

/**
 * 校验 --exclude / --set 目标（必须是已注册的非锁定键；--exclude 也可给整组 ns），
 * 返回 { excluded:Set<'ns'|'ns.key'>, forced:Map<'ns.key', value> }；有错直接退出。
 */
function resolveOverrides(registry, options, parseConfigSetArg) {
  const fields = new Map();
  for (const spec of registry) for (const field of spec.fields) fields.set(`${spec.namespace}.${field.key}`, field);
  const namespaces = new Set(registry.map((spec) => spec.namespace));
  const errors = [];
  const excluded = new Set();
  for (const target of options.exclude) {
    if (namespaces.has(target) || fields.has(target)) excluded.add(target);
    else errors.push(`--exclude ${target}：不是已注册的 namespace 或 namespace.key`);
  }
  const forced = new Map();
  for (const arg of options.set) {
    const parsed = parseConfigSetArg(arg);
    if (parsed === undefined) {
      errors.push(`--set ${arg}：格式应为 <ns.key>=<json值>`);
      continue;
    }
    const id = `${parsed.namespace}.${parsed.key}`;
    const field = fields.get(id);
    if (field === undefined) errors.push(`--set ${id}：未注册的键`);
    else if (field.locked === true) errors.push(`--set ${id}：锁定项不可写进配置文件（加载时也会被丢弃）`);
    else if (excluded.has(id) || excluded.has(parsed.namespace)) errors.push(`--set ${id} 与 --exclude 冲突`);
    else forced.set(id, parsed.value);
  }
  if (errors.length > 0) die(errors.join('\n'), 2);
  return { excluded, forced, fields };
}

/** --set 值与代码默认值的类型不一致时提示（加载时 zod 校验不过会被丢弃）。 */
function typeHint(value) {
  if (value === null) return 'null';
  return Array.isArray(value) ? 'array' : typeof value;
}

/** 源库只读：readonly 打开 → backup() 拷到临时目录 → 读拷贝的 configs 表。 */
async function loadDbRows(dbFile, tmpDir) {
  const require = createRequire(path.join(repoRoot, 'packages', 'core', 'package.json'));
  const Database = require('better-sqlite3');
  const source = new Database(dbFile, { readonly: true, fileMustExist: true });
  const copyFile = path.join(tmpDir, 'snapshot.db');
  try {
    await source.backup(copyFile);
  } finally {
    source.close();
  }
  const copy = new Database(copyFile);
  try {
    const hasTable = copy.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'configs'").get();
    if (hasTable === undefined) die(`${dbFile} 里没有 configs 表（不是 CPM-o Desktop 配置库？）`);
    return copy.prepare('SELECT namespace, key, value_json, version FROM configs ORDER BY namespace, key').all();
  } finally {
    copy.close();
  }
}

const options = parseArgs(process.argv.slice(2));
const dbFile = path.resolve(options.db);
if (!fs.existsSync(dbFile)) die(`库文件不存在：${dbFile}`);
const redactModule = await import(pathToFileURL(path.join(coreDist, 'services', 'config-redact.js')).href).catch(() =>
  die('找不到 packages/core/dist/services/config-redact.js：先 pnpm -r build'),
);
const { buildConfigExportDocument, buildConfigExportTree, parseConfigSetArg, redactConfigTree } =
  redactModule.default ?? redactModule;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-export-config-'));
fs.chmodSync(tmpDir, 0o700); // 库拷贝含明文密钥：临时目录只给自己
try {
  const registry = loadRegistry(tmpDir);
  const { excluded, forced, fields } = resolveOverrides(registry, options, parseConfigSetArg);
  const rows = await loadDbRows(dbFile, tmpDir);

  const values = new Map();
  const unregistered = [];
  const broken = [];
  let seedOnly = 0;
  for (const row of rows) {
    const id = `${row.namespace}.${row.key}`;
    if (!fields.has(id)) {
      unregistered.push(id);
      continue;
    }
    try {
      values.set(id, { value: JSON.parse(row.value_json), changed: Number(row.version) > 1 });
      if (Number(row.version) <= 1) seedOnly++;
    } catch {
      broken.push(id);
    }
  }

  const tree = buildConfigExportTree(
    registry,
    (namespace, key) => {
      const id = `${namespace}.${key}`;
      if (excluded.has(id) || excluded.has(namespace)) return { excluded: true };
      if (forced.has(id)) return { value: forced.get(id), changed: true, forced: true };
      return values.get(id);
    },
    { mode: options.mode },
  );
  const secretKeys = registry.flatMap((spec) =>
    spec.fields.filter((field) => field.secret === true).map((field) => `${spec.namespace}.${field.key}`),
  );
  // 不带密钥时输出脱敏树；带密钥时仍跑一遍规则，只为报告「哪些敏感值原样保留」
  const redacted = redactConfigTree(tree, { secretKeys });
  const outputTree = options.includeSecrets ? tree : redacted.tree;
  const document = buildConfigExportDocument(outputTree, {
    redactions: options.includeSecrets ? [] : redacted.redactions,
    warnings: redacted.warnings,
    secretsIncluded: options.includeSecrets,
    mode: options.mode,
  });
  const text = `${JSON.stringify(document, null, 2)}\n`;

  if (options.out !== undefined) {
    const outFile = path.resolve(options.out);
    if (outFile === dbFile) die('--out 不能指向源库');
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    if (options.includeSecrets) {
      fs.writeFileSync(outFile, text, { mode: 0o600 });
      fs.chmodSync(outFile, 0o600); // 覆盖已存在文件时 mode 选项不生效，补一刀
    } else {
      fs.writeFileSync(outFile, text);
    }
  } else {
    process.stdout.write(text);
  }

  // ─── stderr 摘要（只有路径 / 计数，绝无值） ───
  const log = (line = '') => process.stderr.write(`${line}\n`);
  const nsCount = Object.keys(outputTree).length;
  const keyCount = Object.values(outputTree).reduce((sum, entry) => sum + Object.keys(entry).length, 0);
  const modeNote = { changed: '改过（version>1）且 ≠ 默认值的键', 'non-default': '与默认值不同的键（含陈旧种子）', all: '全部非锁定键' };
  log(`已导出 ${nsCount} 个配置面 / ${keyCount} 个键（${modeNote[options.mode]}）→ ${options.out !== undefined ? path.resolve(options.out) : 'stdout'}`);
  log(`源库 configs ${rows.length} 行：已注册 ${rows.length - unregistered.length - broken.length}（其中仅种子 version=1 的 ${seedOnly} 行${options.mode === 'changed' ? '不参与导出' : ''}）`);
  for (const [id, value] of forced) {
    const expected = typeHint(fields.get(id)?.defaultValue);
    const given = typeHint(value);
    const note = expected !== given && expected !== 'undefined' ? `（注意：默认值是 ${expected}，这里是 ${given}，加载时校验不过会被丢弃）` : '';
    log(`--set ${id}${note}`);
  }
  if (excluded.size > 0) log(`--exclude：${[...excluded].join('、')}`);
  if (options.includeSecrets) {
    log('');
    log('!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!');
    log(`!! 警告：--include-secrets —— 输出文件含明文密钥（已 chmod 600），勿外传、勿提交仓库 !!`);
    log(`!! 按脱敏规则本应抹掉的 ${redacted.redactions.length} 处敏感值均原样保留：`);
    for (const entry of redacted.redactions) log(`!!   ${entry}`);
    log('!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!');
  } else if (redacted.redactions.length > 0) {
    log(`已脱敏 ${redacted.redactions.length} 处（使用者需自行填写）：`);
    for (const entry of redacted.redactions) log(`  - ${entry}`);
  } else {
    log('无需脱敏的位置。');
  }
  if (redacted.warnings.length > 0) {
    log(`提示 ${redacted.warnings.length} 处（未改值）：`);
    for (const entry of redacted.warnings) log(`  - ${entry}`);
  }
  if (unregistered.length > 0) log(`跳过 ${unregistered.length} 条未注册的库行（旧版遗留键）：${unregistered.join('、')}`);
  if (broken.length > 0) log(`跳过 ${broken.length} 条 value_json 解析失败的库行：${broken.join('、')}`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
