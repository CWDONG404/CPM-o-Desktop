/**
 * 随包内置配方来源（builtin）：目录装得上、解析得出条目、默认项是挑定的那一条；
 * 来源优先级（外部来源能用时仍优先外部，都不就绪才落到内置）；
 * 没有任何自带来源的发行形态下「拉取原生配方」不再是死路；
 * 以及老库补这条来源的迁移（只换从没改过的种子行）。
 *
 * 随包那份目录只做结构 / 契约级断言（能解析、default 唯一且在最前、不夹带凭据、引用的 builtin 音频真在包里、
 * 方言都有 codec），内容断言钉在测试自带的 fixture 上——同一组测试要对任何发行的那份目录都成立。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { O5RecipeSourceConfig } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { ConfigService } from '../src/services/config';
import { ConfigRegistry, withEnabledField } from '../src/services/configurable';
import { o5ConfigSpec } from '../src/plugins/o5-adapter';
import {
  BUILTIN_RECIPE_CATALOG_FILE,
  BUILTIN_RECIPE_SOURCE_IDS,
  BUILTIN_RECIPE_SOURCE_TYPE,
  DEFAULT_RECIPE_SOURCES,
  builtinRecipeCatalogPath,
  builtinRecipeSource,
  listRecipeSources,
  migrateRecipeSourceDefaults,
  pullRecipes,
  registerRecipeSourceAdapter,
  resetRecipeSourceAdapters,
} from '../src/plugins/o5-adapter/recipe-sources';
import { parseRecipeCatalog } from '../src/plugins/o5-adapter/recipe-sources/catalog';
import { createWireCodec, WIRE_DIALECTS, type WireDialect } from '../src/plugins/o5-adapter/wire-dialect';
import { CONFIG_INITIAL_VERSION } from '../src/constants';

const assetsDir = path.join(__dirname, '..', 'src', 'plugins', 'o5-adapter', 'assets');

/** 随包目录（读不出来直接让测试失败：这份文件本该随包，缺了就是打包漏了）。 */
const readBundled = (): unknown => JSON.parse(fs.readFileSync(builtinRecipeCatalogPath(), 'utf8'));

const contexts: Context[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

/** 真实配置注册表 + 内存库（pullRecipes 要逐字段预览，预览走真的 zod 校验）。 */
async function configDeps(): Promise<{ registry: ConfigRegistry; service: ConfigService }> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  await ctx.start();
  contexts.push(ctx);
  const service = new ConfigService(ctx.sqlite.db, path.join(os.tmpdir(), 'cpm-builtin-recipe-no-such-config.json'));
  const registry = new ConfigRegistry();
  registry.bindFileLayer(service);
  const effective = withEnabledField(o5ConfigSpec);
  registry.register(effective);
  service.seedDefaults(effective.namespace, effective.defaults as Record<string, unknown>);
  return { registry, service };
}

/** 来源服务依赖（httpGet 故意会抛：内置来源一个请求都不该发）。 */
function deps(sources: O5RecipeSourceConfig[], backendWsUrl = '', config?: { registry: ConfigRegistry; service: ConfigService }) {
  return {
    ...(config ?? {}),
    sources: () => sources,
    context: () => ({
      o5: { backendWsUrl, backendToken: '', tlsInsecureSkipVerify: false },
      secretOf: () => undefined,
      httpGet: async () => {
        throw new Error('内置来源不该发任何请求');
      },
    }),
  };
}

const builtinEntry = (): O5RecipeSourceConfig =>
  DEFAULT_RECIPE_SOURCES.find((source) => source.id === BUILTIN_RECIPE_SOURCE_IDS.builtin)!;

describe('随包内置配方来源（builtin）', () => {
  it('是公共代码里的第三个内置来源，排在清单最后（兜底而不是首选）', () => {
    expect(DEFAULT_RECIPE_SOURCES.map((source) => source.id)).toEqual(['deployment', 'custom-url', 'builtin']);
    expect(builtinEntry()).toMatchObject({ type: BUILTIN_RECIPE_SOURCE_TYPE, enabled: true });
    // 没有地址、没有密钥：这条来源不需要任何前置设置
    expect(builtinEntry().url).toBeUndefined();
    expect(builtinRecipeSource.configFields).toBeUndefined();
  });

  it('文件在就算就绪（不发请求、不看网络）', () => {
    expect(fs.existsSync(builtinRecipeCatalogPath())).toBe(true);
    expect(builtinRecipeSource.readiness(builtinEntry(), deps([]).context())).toBeUndefined();
  });

  it('装载并解析出条目：ok、零告警、读取位置就是随包文件路径', async () => {
    const pulled = await pullRecipes(deps([builtinEntry()], '', await configDeps()) as never, { sourceId: BUILTIN_RECIPE_SOURCE_IDS.builtin });
    expect(pulled.ok).toBe(true);
    expect(pulled.failure).toBeUndefined();
    expect(pulled.warnings).toEqual([]);
    expect(pulled.recipes.length).toBeGreaterThan(0);
    expect(pulled.location).toBe(builtinRecipeCatalogPath());
    expect(pulled.location.endsWith(BUILTIN_RECIPE_CATALOG_FILE)).toBe(true);
  });

  it('默认项是挑定的那一条（判据：仓内有 codec 与测试的最新方言 semantic-v5），且排在第一位', async () => {
    const pulled = await pullRecipes(deps([builtinEntry()], '', await configDeps()) as never, { sourceId: BUILTIN_RECIPE_SOURCE_IDS.builtin });
    expect(pulled.ok).toBe(true);
    const first = pulled.recipes[0]!;
    expect(first.default).toBe(true);
    expect(pulled.recipes.filter((recipe) => recipe.default === true)).toHaveLength(1);
    // 方言取自预览后的字段（preview 不改值，只判能不能写）
    const dialect = first.fields.find((field) => field.path === 'o5-adapter.dialect')?.next;
    expect(dialect).toBe('semantic-v5');
  });
});

describe('随包目录（结构 / 契约级）', () => {
  it('能解析、零告警、default 恰一条且排在最前', () => {
    const parsed = parseRecipeCatalog(readBundled());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.warnings).toEqual([]);
    expect(parsed.catalog.recipes.length).toBeGreaterThan(0);
    expect(parsed.catalog.recipes.filter((item) => item.default === true)).toHaveLength(1);
    expect(parsed.catalog.recipes[0]!.default).toBe(true);
  });

  it('一条端点 / 凭据都不夹带（同一份文件要对每个发行版都成立）', () => {
    const parsed = parseRecipeCatalog(readBundled());
    if (!parsed.ok) throw new Error('bundled catalog invalid');
    for (const item of parsed.catalog.recipes) {
      expect(Object.keys(item.values).filter((key) => /apikey|token|secret/i.test(key)), item.id).toEqual([]);
      // 端点与凭据按定义不属于配方；顺带钉住「别往里塞地址」
      expect(Object.keys(item.values), item.id).not.toContain('o5-adapter.backendWsUrl');
      expect(Object.keys(item.values), item.id).not.toContain('o5-adapter.backendToken');
      expect(JSON.stringify(item.values), item.id).not.toMatch(/wss?:\/\//);
    }
  });

  it('每条的方言都在 WIRE_DIALECTS 里、createWireCodec 真能造出对应 codec', () => {
    const parsed = parseRecipeCatalog(readBundled());
    if (!parsed.ok) throw new Error('bundled catalog invalid');
    let checked = 0;
    for (const item of parsed.catalog.recipes) {
      const dialect = item.values['o5-adapter.dialect'];
      expect(typeof dialect, item.id).toBe('string');
      expect(WIRE_DIALECTS as readonly string[], item.id).toContain(dialect);
      expect(createWireCodec(dialect as WireDialect).dialect, item.id).toBe(dialect);
      checked += 1;
    }
    expect(checked, '每条配方都该声明方言，否则这条断言是空跑').toBeGreaterThan(0);
  });

  it('引用的 builtin 参考音频都真在随包资产里', () => {
    const parsed = parseRecipeCatalog(readBundled());
    if (!parsed.ok) throw new Error('bundled catalog invalid');
    let checked = 0;
    for (const item of parsed.catalog.recipes) {
      for (const key of ['o5-adapter.systemRefAudioPath', 'o5-adapter.ttsPromptAudioPath']) {
        const value = item.values[key];
        if (typeof value !== 'string' || !value.startsWith('builtin:')) continue;
        checked += 1;
        expect(fs.existsSync(path.join(assetsDir, value.slice('builtin:'.length))), `${item.id} ${key}=${value}`).toBe(true);
      }
    }
    expect(checked, '至少有一条配方用随包音频（builtin:），否则这条断言是空跑').toBeGreaterThan(0);
  });
});

describe('来源优先级（内置是兜底，不是首选）', () => {
  beforeEach(() => resetRecipeSourceAdapters());
  afterEach(() => resetRecipeSourceAdapters());

  /** 一个「自带来源」适配器：模拟内部发行装上配置中心来源的情形（它把自己排到最前）。 */
  const extraAdapter = {
    type: 'demo-center',
    defaultSource: { id: 'demo-center', label: 'Demo 配置中心', type: 'demo-center', enabled: true, server: 'https://demo.example.com' },
    defaultSourceFirst: true,
    readiness: () => undefined,
    fetch: async () => ({ ok: true as const, location: 'demo', catalog: { version: 1, recipes: [] }, warnings: [] }),
  };

  it('配了模型端点：默认仍是「部署自报」，内置目录只是列表里的兜底', () => {
    const listed = listRecipeSources(deps([...DEFAULT_RECIPE_SOURCES], 'wss://voice.example.com/e/demo/v1/realtime') as never);
    expect(listed.defaultSourceId).toBe('deployment');
    expect(listed.sources.map((source) => [source.id, source.ready])).toEqual([
      ['deployment', true],
      ['custom-url', false],
      ['builtin', true],
    ]);
  });

  it('装了自带来源适配器：默认是它（外部优先），内置目录照样排最后', () => {
    registerRecipeSourceAdapter(extraAdapter);
    const listed = listRecipeSources(deps([...DEFAULT_RECIPE_SOURCES], 'wss://voice.example.com/e/demo/v1/realtime') as never);
    expect(listed.defaultSourceId).toBe('demo-center');
    expect(listed.sources[listed.sources.length - 1]!.id).toBe('builtin');
  });

  it('公开发行形态（没有自带来源）+ 没填端点：默认落到内置目录，而不是停在一个填不出地址的空框上', async () => {
    const listed = listRecipeSources(deps([...DEFAULT_RECIPE_SOURCES]) as never);
    // 两个外部来源都不就绪：部署自报缺端点、自定义 URL 缺地址
    expect(listed.sources.map((source) => [source.id, source.ready, source.notReadyCode])).toEqual([
      ['deployment', false, 'missing-endpoint'],
      ['custom-url', false, 'missing-url'],
      ['builtin', true, undefined],
    ]);
    expect(listed.defaultSourceId).toBe('builtin');
    // 而且照着默认选中项拉，真能拉出配方（整条链不是死路）
    const pulled = await pullRecipes(deps([...DEFAULT_RECIPE_SOURCES], '', await configDeps()) as never, { sourceId: listed.defaultSourceId });
    expect(pulled.ok).toBe(true);
    expect(pulled.recipes.length).toBeGreaterThan(0);
  });

  it('内置目录被用户关掉：不出现在列表里，默认回落到第一个装得了的来源（不无中生有）', () => {
    const sources = DEFAULT_RECIPE_SOURCES.map((source) =>
      source.id === BUILTIN_RECIPE_SOURCE_IDS.builtin ? { ...source, enabled: false } : { ...source },
    );
    const listed = listRecipeSources(deps(sources) as never);
    expect(listed.sources.map((source) => source.id)).toEqual(['deployment', 'custom-url']);
    expect(listed.defaultSourceId).toBe('deployment');
  });
});

describe('老库迁移（缺省来源清单补上内置目录）', () => {
  /** 最小 ConfigService 替身：只实现迁移用到的四个方法。 */
  function service(stored: unknown, version: number, fromFile = false) {
    const calls: unknown[] = [];
    return {
      calls,
      hasFile: () => fromFile,
      dbVersion: () => version,
      getDb: () => stored,
      migrateValue: (_ns: string, _key: string, value: unknown) => {
        calls.push(value);
        return version + 1;
      },
    };
  }
  const legacy = () => DEFAULT_RECIPE_SOURCES.filter((source) => source.id !== BUILTIN_RECIPE_SOURCE_IDS.builtin).map((source) => ({ ...source }));
  const log = () => undefined;

  it('从没改过的旧缺省种子行（version=1 且值等于旧缺省）：换成含内置目录的新缺省', () => {
    const svc = service(legacy(), CONFIG_INITIAL_VERSION);
    expect(migrateRecipeSourceDefaults(svc as never, log)).toBe(true);
    expect((svc.calls[0] as O5RecipeSourceConfig[]).map((source) => source.id)).toEqual(['deployment', 'custom-url', 'builtin']);
  });

  it('键序不同的等价种子行照样认（DB 里存的是 JSON 字符串，键序未必一致）', () => {
    const reordered = legacy().map((source) => Object.fromEntries(Object.entries(source).reverse()));
    expect(migrateRecipeSourceDefaults(service(reordered, CONFIG_INITIAL_VERSION) as never, log)).toBe(true);
  });

  it('用户改过的一律不动：version>1、值不是旧缺省、配置文件提供，三种都跳过', () => {
    expect(migrateRecipeSourceDefaults(service(legacy(), CONFIG_INITIAL_VERSION + 1) as never, log)).toBe(false);
    const edited = [...legacy(), { id: 'mine', label: '我的目录', type: 'url', enabled: true, url: 'https://a.example.com/c.json' }];
    expect(migrateRecipeSourceDefaults(service(edited, CONFIG_INITIAL_VERSION) as never, log)).toBe(false);
    expect(migrateRecipeSourceDefaults(service(legacy(), CONFIG_INITIAL_VERSION, true) as never, log)).toBe(false);
  });

  it('幂等：新库里已含内置目录的种子行不再动它', () => {
    const fresh = DEFAULT_RECIPE_SOURCES.map((source) => ({ ...source }));
    expect(migrateRecipeSourceDefaults(service(fresh, CONFIG_INITIAL_VERSION) as never, log)).toBe(false);
  });

  it('迁移内部出错不抛出（配置迁移不许拦住启动）', () => {
    const broken = {
      hasFile: () => false,
      dbVersion: () => CONFIG_INITIAL_VERSION,
      getDb: () => {
        throw new Error('db broken');
      },
      migrateValue: () => 2,
    };
    const lines: string[] = [];
    expect(migrateRecipeSourceDefaults(broken as never, (message) => lines.push(message))).toBe(false);
    expect(lines.join('\n')).toContain('db broken');
  });
});
