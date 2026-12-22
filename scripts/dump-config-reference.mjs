#!/usr/bin/env node
/**
 * 从真实插件注册表生成配置文件参考（docs/config-reference.md + docs/config.example.json）。
 *
 * 数据源 = ConfigRegistry.describeAll()：各插件 spec 的 schema / defaults / uiHints——
 * 文档与代码同源，改了配置面重跑本脚本即可（pnpm config:reference）。
 * 用内存库 + 临时工作区 + 空配置文件启动 core，不碰 data/harness.db。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const selfPath = fileURLToPath(import.meta.url);
const OUT_MD = path.join(repoRoot, 'docs', 'config-reference.md');
const OUT_JSON = path.join(repoRoot, 'docs', 'config.example.json');

/**
 * 额外产物只在各发行树的导出阶段显式选择；内部默认只生成 docs/ 下这一套。
 * 模块名运行期拼出、不走静态解析——公开树没有这份内部声明时，默认生成仍然成立，
 * 但显式请求某个变体会 fail-loud，而不是退回生成内部那套或悄悄少一份。
 */
const EXTRA_OUTPUTS_MODULE = ['.', 'oss', 'config-reference-extra-outputs.mjs'].join('/');
const EXTRA_OUTPUTS_URL = new URL(EXTRA_OUTPUTS_MODULE, import.meta.url);
const EXTRA_OUTPUTS_FILE = fileURLToPath(EXTRA_OUTPUTS_URL);

function cliVariant() {
  const inline = process.argv.find((arg) => arg.startsWith('--variant='));
  if (inline !== undefined) {
    const value = inline.slice('--variant='.length).trim();
    if (!value) throw new Error('--variant 需要非空的产物名，例如 --variant overlay');
    return value;
  }
  const index = process.argv.indexOf('--variant');
  if (index === -1) return undefined;
  const value = process.argv[index + 1]?.trim();
  if (!value || value.startsWith('--')) throw new Error('--variant 需要紧随其后的产物名，例如 --variant overlay');
  return value;
}

function validateCliArgs() {
  const args = process.argv.slice(2);
  let consumedVariant = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--allow-shrink') continue;
    if (arg === '--variant') {
      if (consumedVariant) throw new Error('--variant 只能指定一次');
      consumedVariant = true;
      i += 1;
      continue;
    }
    if (arg.startsWith('--variant=')) {
      if (consumedVariant) throw new Error('--variant 只能指定一次');
      consumedVariant = true;
      continue;
    }
    throw new Error(`未知参数「${arg}」；可用参数为 --variant <name> 和 --allow-shrink`);
  }
}

validateCliArgs();
const CLI_VARIANT_NAME = cliVariant();
const ENV_VARIANT_NAME = process.env.CPM_CONFIG_REFERENCE_VARIANT ?? '';
if (CLI_VARIANT_NAME !== undefined && ENV_VARIANT_NAME !== '' && CLI_VARIANT_NAME !== ENV_VARIANT_NAME) {
  throw new Error(`--variant「${CLI_VARIANT_NAME}」与 CPM_CONFIG_REFERENCE_VARIANT「${ENV_VARIANT_NAME}」不一致`);
}
const VARIANT_NAME = CLI_VARIANT_NAME ?? ENV_VARIANT_NAME;

async function loadExtraVariants() {
  try {
    const mod = await import(EXTRA_OUTPUTS_URL.href);
    if (!Array.isArray(mod.default?.variants)) {
      throw new Error('config-reference-extra-outputs.mjs 必须导出 default.variants 数组');
    }
    return mod.default.variants;
  } catch (error) {
    const code = error?.code;
    // 没有这份文件 = 本发行只出一份，属正常形态；其它错误（声明自己坏了）要说出来并且拦住，
    // 免得悄悄少生成一份产物。显式请求变体时，下面的未知变体检查会继续 fail-loud。
    // 只有声明文件本身不存在才是「公开树只有一套」；若声明文件存在但其依赖缺失，
    // 必须把真实错误抛出，不能把坏声明伪装成没有 overlay。
    if ((code !== 'ERR_MODULE_NOT_FOUND' && code !== 'MODULE_NOT_FOUND') || fs.existsSync(EXTRA_OUTPUTS_FILE)) throw error;
    return [];
  }
}

function validateExtraVariants(variants) {
  const names = new Set();
  const outputs = new Set([OUT_MD, OUT_JSON]);
  for (const variant of variants) {
    if (!variant || typeof variant !== 'object' || typeof variant.name !== 'string' || !variant.name.trim()) {
      throw new Error('config-reference-extra-outputs.mjs 中的每个产物必须有非空 name');
    }
    if (names.has(variant.name)) throw new Error(`配置参考产物名重复：${variant.name}`);
    names.add(variant.name);
    if (typeof variant.mdPath !== 'string' || typeof variant.jsonPath !== 'string') {
      throw new Error(`产物「${variant.name}」必须声明 mdPath 和 jsonPath`);
    }
    if (!path.isAbsolute(variant.mdPath) || !path.isAbsolute(variant.jsonPath)) {
      throw new Error(`产物「${variant.name}」的输出路径必须是绝对路径`);
    }
    for (const output of [variant.mdPath, variant.jsonPath]) {
      const relative = path.relative(repoRoot, output);
      if (relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new Error(`产物「${variant.name}」的输出路径必须位于仓库内：${output}`);
      }
      if (outputs.has(output)) throw new Error(`产物「${variant.name}」的输出路径与其它产物重复：${output}`);
      outputs.add(output);
    }
    if (!Array.isArray(variant.omitNamespaces) || variant.omitNamespaces.length === 0 || variant.omitNamespaces.some((item) => typeof item !== 'string' || !item)) {
      throw new Error(`产物「${variant.name}」的 omitNamespaces 必须是非空字符串数组`);
    }
    if (new Set(variant.omitNamespaces).size !== variant.omitNamespaces.length) {
      throw new Error(`产物「${variant.name}」的 omitNamespaces 有重复项`);
    }
    if (variant.prepare !== undefined && typeof variant.prepare !== 'function') {
      throw new Error(`产物「${variant.name}」的 prepare 必须是函数`);
    }
    if (variant.prepareBeforeCore !== undefined && typeof variant.prepareBeforeCore !== 'function') {
      throw new Error(`产物「${variant.name}」的 prepareBeforeCore 必须是函数`);
    }
    if (variant.assertDefaults !== undefined) {
      if (!Array.isArray(variant.assertDefaults) || variant.assertDefaults.length === 0) {
        throw new Error(`产物「${variant.name}」的 assertDefaults 必须是非空数组`);
      }
      for (const item of variant.assertDefaults) {
        if (!item || typeof item.namespace !== 'string' || !item.namespace || typeof item.key !== 'string' || !item.key) {
          throw new Error(`产物「${variant.name}」的 assertDefaults 每项必须有非空 namespace 与 key`);
        }
        if (item.value === undefined) {
          throw new Error(`产物「${variant.name}」的 assertDefaults 每项必须给出期望的 value`);
        }
      }
    }
  }
}

const extraVariants = VARIANT_NAME === '' ? [] : await loadExtraVariants();
validateExtraVariants(extraVariants);
const VARIANT = VARIANT_NAME === '' ? undefined : extraVariants.find((item) => item.name === VARIANT_NAME);
if (VARIANT_NAME !== '' && VARIANT === undefined) {
  throw new Error(
    `没有名叫「${VARIANT_NAME}」的配置参考产物；内部默认只生成 docs/ 下的一套，公开导出请使用已声明的变体。`,
  );
}
const OUTPUT_MD = VARIANT?.mdPath ?? OUT_MD;
const OUTPUT_JSON = VARIANT?.jsonPath ?? OUT_JSON;
const OUTPUTS = [OUTPUT_MD, OUTPUT_JSON];

// 父进程壳：子进程装载一次插件注册表；原生模块（onnxruntime / sherpa）在进程退出期会抛 Napi 异常，
// 让子进程以 134 退出——以「所选产物都在本次运行中更新」为成功判据，父进程给出干净的 0/1。
if (process.env.CPM_CONFIG_REFERENCE_CHILD !== '1') {
  const startedAt = Date.now();
  // 适配器贡献的配置键是在插件装配时并进 spec 的，一个进程里装配一次就定死了。
  // 默认只跑完整内部注册表；公开导出必须显式传 --variant overlay（或等价环境变量）。
  const child = spawnSync(process.execPath, [selfPath, ...process.argv.slice(2)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    // 只读注册表：语音转写 / 声纹锁本机模型的自动下载一律关掉（绝不在生成文档时去下模型）
    env: {
      ...process.env,
      CPM_CONFIG_REFERENCE_CHILD: '1',
      CPM_CONFIG_REFERENCE_VARIANT: VARIANT_NAME,
      CPM_ASR_AUTO_DOWNLOAD: '0',
      CPM_SPEAKER_LOCK_AUTO_DOWNLOAD: '0',
    },
  });
  const line = String(child.stdout).split('\n').find((text) => text.startsWith('已生成'));
  if (line === undefined) {
    process.stderr.write(
      String(child.stderr).split('\n').filter((text) => !text.includes('is not registered') && !/^\s+at /.test(text)).join('\n'),
    );
    console.error(`生成失败（${VARIANT_NAME === '' ? '完整那份' : `产物「${VARIANT_NAME}」`}，子进程退出码 ${child.status ?? child.signal}）`);
    process.exit(1);
  }
  const stale = OUTPUTS.filter((file) => !(fs.existsSync(file) && fs.statSync(file).mtimeMs >= startedAt));
  if (stale.length > 0) {
    console.error(`生成失败：这些产物没有在本次运行中更新：${stale.map((file) => path.relative(repoRoot, file)).join('、')}`);
    process.exit(1);
  }
  console.log(line);
  process.exit(0);
}

const ALLOW_SHRINK = process.argv.includes('--allow-shrink');

/**
 * 第二道：产物**变少**就停下来。
 *
 * 第一道（下面的时间戳）只看得见「dist 比 src 旧」这一维；真出过的事故是另一维——
 * core 构建带错也 emit，dist 崭新但残缺，生成器照常成功，产物少了一个配置面、少了 49 个键，
 * 没有任何人报错。core 侧已置 noEmitOnError 堵住那条路，但「插件这次没装上」还有别的成因
 * （原生模块缺失、apply() 里抛错……），所以这里再按**结果**兜一道：
 * 拿新产物和盘上那份比，配置面或键数变少就拒绝写盘。
 *
 * 比的是 config.example.json（结构化、逐键可数），不是 md（免得将来改版式把判据带崩）。
 * 真要删配置键是一次有意的、少见的动作：加 `--allow-shrink` 显式放行。
 */
function assertNotShrinking(nextJson, baselinePath) {
  if (ALLOW_SHRINK || !fs.existsSync(baselinePath)) return;
  const count = (text) => {
    const data = JSON.parse(text);
    const spaces = Object.keys(data).filter((key) => !key.startsWith('$'));
    return { spaces: spaces.length, keys: spaces.reduce((n, ns) => n + Object.keys(data[ns] ?? {}).length, 0) };
  };
  let before;
  try {
    before = count(fs.readFileSync(baselinePath, 'utf8'));
  } catch {
    return; // 盘上那份读不动 / 不是 JSON：没有可比的基线，不拦
  }
  const after = count(nextJson);
  if (after.spaces < before.spaces || after.keys < before.keys) {
    throw new Error(
      `这次生成的产物「${path.relative(repoRoot, OUTPUT_JSON)}」比盘上那份少：配置面 ${before.spaces} → ${after.spaces}，键 ${before.keys} → ${after.keys}。` +
        '多半是某个插件这次没装上（core 没构建完整 / 原生模块缺失 / 插件 apply 抛错），' +
        '先确认 core 构建是成功的；确实是有意删键就加 --allow-shrink 重跑。',
    );
  }
}

/**
 * 产物是从 core 的**构建结果**里读出来的，所以 dist 比 src 旧就会生成一份「上一版的文档」——
 * 看起来成功、内容却是过期的（这坑踩过两次：core 侧刚改完配置面文案，这边照旧生成出旧文案）。
 * 先对一眼时间戳，旧了就直接失败并指路重建，不出半新不旧的产物。
 */
function assertCoreBuildIsFresh() {
  const srcDir = path.join(repoRoot, 'packages/core/src');
  const distEntry = path.join(repoRoot, 'packages/core/dist/index.js');
  if (!fs.existsSync(distEntry)) throw new Error('packages/core/dist 还没构建：先跑 pnpm --filter @cpmo/core build');
  const distAt = fs.statSync(distEntry).mtimeMs;
  let newest = { at: 0, file: '' };
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ts')) {
        const at = fs.statSync(full).mtimeMs;
        if (at > newest.at) newest = { at, file: path.relative(repoRoot, full) };
      }
    }
  };
  walk(srcDir);
  if (newest.at > distAt) {
    throw new Error(
      `packages/core/dist 比源码旧（${newest.file} 比 dist/index.js 新）：生成出来会是上一版的文案。` +
        '先跑 pnpm --filter @cpmo/core build 再重跑本脚本。',
    );
  }
}

assertCoreBuildIsFresh();

// 这一份的发行口径必须在 core **被 import 之前**装好：后台模型的开箱默认是在
// packages/core 的模块求值期读进 spec defaults 的，import 完再装等于没装
// （而且失败的样子是「生成成功、内容是内部默认值」，所以下面还按结果复核一次）。
await VARIANT?.prepareBeforeCore?.();

const core = await import(path.join(repoRoot, 'packages/core/dist/index.js'));

// 这一份要摘掉的东西，必须在 createApp **之前**摘：适配器贡献的配置键是在插件装配时
// 并进 spec 的（withRecipeSourceConfigFields），装配完再摘只能改到那些「活引用」的缺省值、
// 摘不掉已经并进 schema 的键。放在 core 导入之后，是因为自带适配器是在 core 的模块求值期
// 自己注册上来的——先导入、再摘，顺序反了会被重新注册回去。
await VARIANT?.prepare?.();

/** 子进程里出错的原因（finally 的 process.exit 会抢在 Node 打印异常之前跑，所以自己记一份）。 */
let childFailure;

const workspacesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-config-ref-'));
const app = await core.createApp({
  dbPath: ':memory:',
  workspacesRoot,
  configFile: path.join(workspacesRoot, 'no-such-config.json'),
});
try {
  const gateway = core.createConfigGateway(app.ctx.configRegistry, app.ctx.configCenter);
  const describe = () => gateway.describeAll().sort((a, b) => a.namespace.localeCompare(b.namespace));

  const render = (namespaces) => {
  const md = [];
  md.push('# 配置文件参考（config.json）');
  md.push('');
  if (VARIANT === undefined) {
    md.push('> 本文件由 `pnpm config:reference` 从插件注册表自动生成，勿手改；改配置面后重跑。');
    md.push('> 内部默认只生成这一套；各发行树的配置参考必须在导出阶段按发行口径显式重新生成（`CPM_CONFIG_REFERENCE_VARIANT=<变体> pnpm config:reference`）。');
  } else {
    md.push('> 本文件由发行树的导出阶段从插件注册表显式生成，勿手改；改配置面后按导出流程重生成。');
    md.push(`> 这是本发行树（\`${VARIANT.name}\`）的配置参考：默认值取自本树的发行口径，内部默认生成步骤不会写入这一份。`);
  }
  md.push('');
  md.push('**根文件路径**：`CPM_CONFIG_FILE`（默认 `~/.cpm-harness/config.json`；沙盒启动器默认 `$CPMO_HOME/config.json`）。');
  md.push('');
  md.push('**结构**：`{ "<namespace>": { "<key>": <value> } }`，键与设置页字段同名，值类型见下表。根文件可用 `$include` 拆分职责：');
  md.push('');
  md.push('```json');
  md.push('{');
  md.push('  "$include": ["./config/foreground.json", "./config/background.json", "./config/tools.json"],');
  md.push('  "interaction": { "frontendTextMaxChars": 200 }');
  md.push('}');
  md.push('```');
  md.push('');
  md.push('include 路径相对声明它的文件解析，可嵌套；按数组顺序合并，后面的覆盖前面的，当前文件再覆盖全部 include。同一 namespace 按 key 浅合并。');
  md.push('');
  md.push('**优先级**：合并后的配置文件层 > 设置页/配置中心（SQLite）> 代码默认值——有配置文件就优先走配置，但只对文件里实际写了的键；这些键在设置页标「配置文件」且只读（设置页 / 工具页写入返回 400 并指明来源文件），没写的键照旧由设置页管理。密钥取值链：配置文件 > 配置中心 > 环境变量（每级空串视为未提供）。');
  md.push('');
  md.push('**工具开关**：前台原生工具用 `o5-adapter.*Enabled`，后台内建工具用 `brain-tools.*Enabled`，所有工具还可用 `tools.switchOverrides.<工具名>.frontend/background/skill` 控制表面。内建工具实际状态取原生开关与对应表面开关的逻辑与；动态工具取审核/激活状态与表面开关的逻辑与。');
  md.push('');
  md.push('**规则**：');
  md.push('- 根文件和 include 只在启动时读一次（改文件需重启）；文件值不进配置中心、不产生版本历史；');
  md.push('- 根上以 `$` 开头的非对象项（如 `"$comment"` 说明串、`"$redacted"` 清单）加载时忽略，可放说明文字；');
  md.push('- include 缺失、损坏、非法或循环引用会被跳过，不阻断启动；`GET /api/v1/config/source` 返回实际加载文件与错误；');
  md.push('- 未知键 / 锁定项（`locked`）/ 校验失败的值启动时被丢弃并打日志，同一接口可查看被丢弃的键；');
  md.push('- 每个配置面都自动带 `enabled`（插件级开关），关闭后能力方法返回「已停用」降级说明；');
  md.push('- `secret` 字段可写明文（沙盒单机库语义），GUI 只回脱敏形态；也可改走对应环境变量。文件里留空 `""` 的密钥（及键名形似凭据的留空项）视为未提供，沿用设置页 / 环境变量；');
  md.push('- 当前配置可导出成本文件格式：`GET /api/v1/config/export`（永远脱敏；只含真正改过——配置文件提供或 `configs.version > 1`——且与默认值不同的项）或 `node scripts/export-config.mjs --db <库> [--out <file>] [--all | --non-default] [--exclude <ns.key|ns>]… [--set <ns.key>=<json值>]… [--include-secrets]`。');
  md.push('');
  md.push('全量默认值样例：[`config.example.json`](./config.example.json)——**只挑要固定的键**抄进自己的配置文件：文件里写了的键会优先于设置页并在设置页锁定，照单全抄会把整个设置页锁成只读；缺省即代码默认值。');
  md.push('');
  md.push('## 目录');
  md.push('');
  for (const ns of namespaces) md.push(`- [\`${ns.namespace}\`](#${ns.namespace}) — ${ns.label}`);
  md.push('');

  const example = {
    $comment:
      VARIANT === undefined
        ? '全量默认值样例（pnpm config:reference 生成）：只挑要固定的键抄进 ~/.cpm-harness/config.json——文件里写了的键优先于设置页并在设置页锁定；密钥留空即沿用设置页 / 环境变量。根上以 $ 开头的说明项加载时忽略。各发行树的参考须在导出阶段按本树发行口径显式生成。'
        : `本发行树（${VARIANT.name}）的全量默认值样例（导出阶段按本树发行口径生成）：只挑要固定的键抄进配置文件；文件里写了的键优先于设置页并在设置页锁定；密钥留空即沿用设置页 / 环境变量。根上以 $ 开头的说明项加载时忽略。`,
  };
  const tierLabel = { common: '常用', advanced: '高级', locked: '锁定' };
  const fmt = (value) => {
    const text = JSON.stringify(value);
    if (text === undefined) return '';
    const oneLine = text.replace(/\|/g, '\\|');
    return oneLine.length > 80 ? `\`${oneLine.slice(0, 77)}…\`` : `\`${oneLine}\``;
  };
  const escapeCell = (text) => String(text ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

  for (const ns of namespaces) {
    md.push(`## \`${ns.namespace}\``);
    md.push('');
    md.push(`**${ns.label}**${ns.description ? ` — ${ns.description}` : ''}`);
    md.push('');
    md.push('| 键 | 类型 | 默认值 | 档位 | 说明 |');
    md.push('| --- | --- | --- | --- | --- |');
    const values = {};
    for (const field of ns.fields) {
      const kind = field.kind === 'enum' ? `enum(${(field.enumOptions ?? []).join(' / ')})` : field.kind;
      const isSecret = field.kind === 'secret';
      const defaultValue = isSecret ? '' : field.defaultValue;
      const tier = tierLabel[field.uiHint.tier] ?? field.uiHint.tier;
      const note = [field.uiHint.help ?? '', field.uiHint.tier === 'locked' && field.uiHint.lockReason ? `锁定原因：${field.uiHint.lockReason}` : '']
        .filter(Boolean)
        .join(' ');
      md.push(`| \`${field.key}\` | ${kind} | ${isSecret ? '`""`（密钥）' : fmt(defaultValue)} | ${tier} | ${escapeCell(field.uiHint.label)}${note ? `：${escapeCell(note)}` : ''} |`);
      if (field.uiHint.tier !== 'locked') values[field.key] = defaultValue;
    }
    md.push('');
    example[ns.namespace] = values;
  }

  return { md: md.join('\n'), json: `${JSON.stringify(example, null, 2)}\n` };
  };

  const described = describe();
  const keys = (list) => list.reduce((n, ns) => n + ns.fields.length, 0);

  if (VARIANT === undefined) {
    // 完整那份：本仓装着的全部插件
    const out = render(described);
    assertNotShrinking(out.json, OUT_JSON);
    fs.mkdirSync(path.dirname(OUT_MD), { recursive: true });
    fs.writeFileSync(OUT_MD, out.md);
    fs.writeFileSync(OUT_JSON, out.json);
    console.log(`已生成 docs/config-reference.md（${described.length} 个配置面，${keys(described)} 个键）与 docs/config.example.json`);
  } else {
    // 声明的某一份：prepare 已在 createApp 之前摘过东西，这里再按 omitNamespaces 略去整面
    const omit = VARIANT.omitNamespaces ?? [];
    // fail-loud：声明要略去的配置面压根不存在 = 这份声明过期了（改名 / 去掉了），
    // 或者这次装配不完整。两种都不能悄悄出一份不对的产物。
    const known = new Set(described.map((ns) => ns.namespace));
    const stale = omit.filter((ns) => !known.has(ns));
    if (stale.length > 0) {
      throw new Error(
        `产物「${VARIANT.name}」声明要略去的配置面在注册表里不存在：${stale.join(', ')}——` +
          '要么它改名 / 去掉了（改那份声明），要么贡献它的插件这次没装上（先确认完整那份是对的）。',
      );
    }
    const list = described.filter((ns) => !omit.includes(ns.namespace));
    // fail-loud：按**结果**复核这一份该有的默认值（发行口径有没有真装进去）。
    // 前面 prepareBeforeCore 那一步要是没生效，产物会「生成成功、内容却是内部默认值」——
    // 那是最该当场拦住的一种失败，所以不靠人去 diff 文档。
    for (const expect of VARIANT.assertDefaults ?? []) {
      const ns = list.find((item) => item.namespace === expect.namespace);
      const field = ns?.fields.find((item) => item.key === expect.key);
      if (field === undefined) {
        throw new Error(
          `产物「${VARIANT.name}」要复核的默认值 ${expect.namespace}.${expect.key} 在这次的注册表里不存在：` +
            '要么它改名 / 去掉了（改那份声明），要么贡献它的插件这次没装上。',
        );
      }
      if (field.defaultValue !== expect.value) {
        throw new Error(
          `产物「${VARIANT.name}」的 ${expect.namespace}.${expect.key} 默认值是 ${JSON.stringify(field.defaultValue)}，` +
            `期望 ${JSON.stringify(expect.value)}——这一份的发行口径没有生效（protocol 的 dist 过期？` +
            'core 在装口径之前就被 import 了？），生成出来会是别的发行版的默认值，已拒绝写盘。',
        );
      }
    }
    const out = render(list);
    assertNotShrinking(out.json, VARIANT.jsonPath);
    fs.mkdirSync(path.dirname(VARIANT.mdPath), { recursive: true });
    fs.writeFileSync(VARIANT.mdPath, out.md);
    fs.writeFileSync(VARIANT.jsonPath, out.json);
    console.log(
      `已生成 ${path.relative(repoRoot, VARIANT.mdPath)}（${list.length} 个配置面，${keys(list)} 个键）与 ${path.relative(repoRoot, VARIANT.jsonPath)}`,
    );
  }

} catch (error) {
  // 下面 finally 里的 process.exit 会抢在 Node 打印未捕获异常之前跑掉，
  // 所以这里必须自己把原因说出来——否则父进程只看得到「少了一行汇总」，查不出为什么。
  childFailure = error instanceof Error ? error.message : String(error);
  console.error(`生成失败：${childFailure}`);
} finally {
  fs.rmSync(workspacesRoot, { recursive: true, force: true });
  // 不走 app.stop()：感知/ASR 等原生模块（onnxruntime / sherpa）在进程退出期 dispose 会抛 Napi 异常，
  // 文档已写完、库是内存库、工作区已删，直接退出即可
  process.exit(childFailure === undefined ? 0 : 1);
}
