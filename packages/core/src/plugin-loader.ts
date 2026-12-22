/**
 * 插件装载器：扫描 plugins 目录，逐个 ctx.plugin() 装载。
 *
 * 运行时从 dist/plugins/<name>/index.js 装载；每个插件模块导出 {name, inject?, apply}。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Context } from 'cordis';

export interface LoadedPlugin {
  dir: string;
  name: string;
}

/**
 * 优先装载的插件（其余按目录名字典序）：config-center 提供 configCenter/configRegistry，
 * 各 ConfigurablePlugin 插件的 inject 依赖它，必须先就位；metrics 紧随其后，
 * 供各插件插桩（可选依赖，缺席时插桩静默跳过）；wire-ledger 同理
 * （o5-adapter 可选依赖它落 wire 台账）。
 */
const PLUGIN_LOAD_FIRST: readonly string[] = ['config-center', 'metrics', 'wire-ledger'];

function pluginLoadRank(dirName: string): number {
  const index = PLUGIN_LOAD_FIRST.indexOf(dirName);
  return index >= 0 ? index : PLUGIN_LOAD_FIRST.length;
}

interface PluginModule {
  name?: string;
  inject?: string[];
  apply?: (ctx: Context, config?: unknown) => void;
  default?: unknown;
}

export interface LoadPluginsOptions {
  /** 按目录名跳过不装载的插件（eval-bridge 模式不起感知链 / 桌宠等依赖浏览器端口的插件）。 */
  exclude?: readonly string[];
}

export function loadPlugins(ctx: Context, pluginsDir: string, options: LoadPluginsOptions = {}): LoadedPlugin[] {
  const loaded: LoadedPlugin[] = [];
  if (!fs.existsSync(pluginsDir)) return loaded;
  const excluded = new Set(options.exclude ?? []);
  const entries = fs
    .readdirSync(pluginsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !excluded.has(entry.name))
    .sort((a, b) => pluginLoadRank(a.name) - pluginLoadRank(b.name) || a.name.localeCompare(b.name));
  for (const entry of entries) {
    const dir = path.join(pluginsDir, entry.name);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require(dir) as PluginModule;
    if (typeof mod.apply !== 'function') continue;
    ctx.plugin(mod as Parameters<Context['plugin']>[0]);
    loaded.push({ dir, name: mod.name ?? entry.name });
  }
  return loaded;
}
