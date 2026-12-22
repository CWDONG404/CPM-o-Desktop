/**
 * 配方预览与写入（真实注册表 + 真实 o5-adapter / interaction / brain / brain-router 配置面 + 内存库）：
 * 分组判定、拒绝写入（越界 / 当前版本没有的键 / 不允许 / 密钥 / 锁定 / 非法值）、配置文件锁定不覆盖、
 * 相同值不写、按组勾选写入、指纹比对、整体校验后才写；以及来源服务（列表 / 拉取 / 写入）与部署自报来源。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { O5RecipeEntry, O5RecipeSourceConfig } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { ConfigService } from '../src/services/config';
import { ConfigRegistry, withEnabledField } from '../src/services/configurable';
import { o5ConfigSpec } from '../src/plugins/o5-adapter';
import { interactionConfigSpec } from '../src/plugins/interaction-bridge';
import { brainConfigSpec } from '../src/plugins/brain';
import { brainRouterConfigSpec } from '../src/plugins/brain/router-config';
import { parseRecipeCatalog } from '../src/plugins/o5-adapter/recipe-sources/catalog';
import { DEFAULT_RECIPE_SOURCES } from '../src/plugins/o5-adapter/recipe-sources/defaults';
import { deploymentRecipeSource, DEPLOYMENT_RECIPE_ID } from '../src/plugins/o5-adapter/recipe-sources/deployment';
import { applyRecipeFromSource, listRecipeSources, pullRecipes, type RecipeServiceDeps } from '../src/plugins/o5-adapter/recipe-sources';
import { planRecipeWrite, previewRecipe, recipeGroupOf } from '../src/plugins/o5-adapter/recipe-sources/preview';
import type { RecipeSourceContext } from '../src/plugins/o5-adapter/recipe-sources/types';
import type { DefaultsGetter } from '../src/plugins/o5-adapter/native-recipe';

const contexts: Context[] = [];
const tmpDirs: string[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function setup(fileLayer?: Record<string, unknown>): Promise<{ registry: ConfigRegistry; service: ConfigService }> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  await ctx.start();
  contexts.push(ctx);
  let configFile = path.join(os.tmpdir(), 'cpm-recipe-no-such-config.json');
  if (fileLayer !== undefined) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-recipe-'));
    tmpDirs.push(dir);
    configFile = path.join(dir, 'config.json');
    fs.writeFileSync(configFile, JSON.stringify(fileLayer));
  }
  const service = new ConfigService(ctx.sqlite.db, configFile);
  const registry = new ConfigRegistry();
  registry.bindFileLayer(service);
  for (const spec of [o5ConfigSpec, interactionConfigSpec, brainConfigSpec, brainRouterConfigSpec]) {
    const effective = withEnabledField(spec);
    registry.register(effective);
    service.seedDefaults(effective.namespace, effective.defaults as Record<string, unknown>);
  }
  return { registry, service };
}

const entry = (values: Record<string, unknown>, id = 'demo'): O5RecipeEntry => ({ id, label: '演示配方', values });

describe('recipeGroupOf', () => {
  it('o5-adapter.* → o5；三段提示词 → prompts；brain-router.* → router；其余不在可写范围', () => {
    expect(recipeGroupOf('o5-adapter', 'systemSegments')).toBe('o5');
    expect(recipeGroupOf('interaction', 'taskPrompt')).toBe('prompts');
    expect(recipeGroupOf('interaction', 'delegationContract')).toBe('prompts');
    expect(recipeGroupOf('brain', 'systemPrompt')).toBe('prompts');
    expect(recipeGroupOf('brain-router', 'model')).toBe('router');
    expect(recipeGroupOf('brain', 'endpoint')).toBeUndefined();
    expect(recipeGroupOf('interaction', 'amapJsApiKey')).toBeUndefined();
  });
});

describe('previewRecipe', () => {
  it('逐字段判定：write / same / rejected（各拒绝原因），密钥值不回显', async () => {
    const deps = await setup();
    const preview = previewRecipe(
      entry({
        'o5-adapter.checkpointProfileId': 'demo_checkpoint_v1',
        // same 判定的用例：配方给的值与当前生效值一致才算 same，所以这里写 o5-adapter 的缺省协议（缺省改了要跟着改）
        'o5-adapter.dialect': 'semantic-v5',
        'o5-adapter.backendWsUrl': 'wss://evil.example.com/ws',
        'o5-adapter.segmentsLayout': 'x',
        'o5-adapter.unitPolicy': 'not-an-object',
        'o5-adapter.backendToken': 'sk-should-not-echo',
        'brain.endpoint': 'https://other.example.com/v1',
        'brain.apiKey': 'sk-should-not-echo-either',
        'brain-router.baseUrl': 'https://router.example.com/v1',
        'brain-router.timeoutMs': 3_000,
        nodot: 1,
      }),
      deps,
    );
    const byPath = Object.fromEntries(preview.fields.map((field) => [field.path, field]));
    expect(byPath['o5-adapter.checkpointProfileId']).toMatchObject({ status: 'write', group: 'o5', current: '', next: 'demo_checkpoint_v1', label: 'Checkpoint Profile ID' });
    expect(byPath['o5-adapter.dialect']).toMatchObject({ status: 'same', group: 'o5', current: 'semantic-v5', next: 'semantic-v5' });
    expect(byPath['o5-adapter.backendWsUrl']).toMatchObject({ status: 'rejected', rejectCode: 'not-allowed' });
    expect(byPath['o5-adapter.segmentsLayout']).toMatchObject({ status: 'rejected', rejectCode: 'locked' });
    expect(byPath['o5-adapter.unitPolicy']).toMatchObject({ status: 'rejected', rejectCode: 'invalid' });
    expect(byPath['o5-adapter.backendToken']).toMatchObject({ status: 'rejected', rejectCode: 'secret', next: '' });
    expect(byPath['brain.endpoint']).toMatchObject({ status: 'rejected', rejectCode: 'out-of-scope' });
    expect(byPath['brain.apiKey']).toMatchObject({ status: 'rejected', rejectCode: 'secret', next: '' });
    expect(byPath['brain-router.timeoutMs']).toMatchObject({ status: 'write', group: 'router' });
    // 集成分支的 brain-router 还没有 baseUrl：当前版本没有这个键 → 拒绝写入（路由器线加上后自动变成可写）
    if (!('baseUrl' in brainRouterConfigSpec.schema.shape)) {
      expect(byPath['brain-router.baseUrl']).toMatchObject({ status: 'rejected', rejectCode: 'unknown-key', group: 'router' });
    }
    expect(byPath.nodot).toMatchObject({ status: 'rejected', rejectCode: 'bad-path' });
    expect(JSON.stringify(preview)).not.toContain('should-not-echo');
  });

  it('配置文件提供的键标 locked-file，带来源文件，不进写入计划', async () => {
    const deps = await setup({ 'o5-adapter': { checkpointProfileId: 'from-file' } });
    const preview = previewRecipe(entry({ 'o5-adapter.checkpointProfileId': 'from-recipe' }), deps);
    expect(preview.fields[0]).toMatchObject({ status: 'locked-file', current: 'from-file', next: 'from-recipe' });
    expect(preview.fields[0]!.sourceFile).toMatch(/config\.json$/);
    expect(planRecipeWrite(preview, ['o5']).writes.size).toBe(0);
  });

  it('字段按「组 → 设置页顺序」排（来源给的顺序不可靠：有的来源按键名排序下发）', async () => {
    const deps = await setup();
    const preview = previewRecipe(
      entry({
        'brain-router.model': 'm',
        'brain.systemPrompt': 'b',
        'interaction.taskPrompt': 't',
        'o5-adapter.unitPolicy': {},
        'o5-adapter.systemSegments': [],
        'o5-adapter.checkpointProfileId': 'p',
        'asr.endpoint': 'x',
      }),
      deps,
    );
    expect(preview.fields.map((field) => field.path)).toEqual([
      'o5-adapter.systemSegments',
      'o5-adapter.checkpointProfileId',
      'o5-adapter.unitPolicy',
      'interaction.taskPrompt',
      'brain.systemPrompt',
      'brain-router.model',
      'asr.endpoint',
    ]);
  });

  it('指纹只随 id + values 变化', async () => {
    const deps = await setup();
    const a = previewRecipe(entry({ 'o5-adapter.checkpointProfileId': 'a' }), deps);
    const b = previewRecipe({ ...entry({ 'o5-adapter.checkpointProfileId': 'a' }), label: '改了名字' }, deps);
    const c = previewRecipe(entry({ 'o5-adapter.checkpointProfileId': 'b' }), deps);
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.fingerprint).not.toBe(c.fingerprint);
  });

  it('随仓发布的目录在当前版本上没有被拒字段；带了 brain-router.* 的配方那一组也全可写（路由线已合入）', async () => {
    const deps = await setup();
    const catalog = parseRecipeCatalog(JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', '..', '..', 'docs', 'recipes', 'o5-recipes.catalog.json'), 'utf8')));
    expect(catalog.ok).toBe(true);
    if (!catalog.ok) return;
    expect(Object.keys(brainRouterConfigSpec.schema.shape)).toEqual(expect.arrayContaining(['mode', 'baseUrl']));
    for (const recipe of catalog.catalog.recipes) {
      const fields = previewRecipe(recipe, deps).fields;
      expect(fields.filter((field) => field.status === 'rejected'), recipe.id).toEqual([]);
      // 配方带不带路由器组随发行而定；带了就必须是能写的（不能是「当前版本没有这个配置项」）
      const router = fields.filter((field) => field.group === 'router');
      expect(router.every((field) => field.status === 'write' || field.status === 'same'), JSON.stringify(router)).toBe(true);
    }
  });

  it('brain-router.mode / baseUrl 确实可写（路由线合入的契约，用自带条目钉，不依赖随仓目录带不带它）', async () => {
    const deps = await setup();
    const fields = previewRecipe(entry({ 'brain-router.mode': 'hybrid', 'brain-router.baseUrl': 'https://router.example.com/v1' }), deps).fields;
    const router = fields.filter((field) => field.group === 'router');
    expect(router.map((field) => field.key)).toEqual(expect.arrayContaining(['mode', 'baseUrl']));
    expect(router.every((field) => field.status === 'write' || field.status === 'same')).toBe(true);
  });

  it('目录里凡是带了三段提示词的配方，其内容就是注册表当前的默认值（前台两段挪到 interaction-bridge/prompts.ts 后仍是同一份文本）', () => {
    const catalog = parseRecipeCatalog(JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', '..', '..', 'docs', 'recipes', 'o5-recipes.catalog.json'), 'utf8')));
    expect(catalog.ok).toBe(true);
    if (!catalog.ok) return;
    const expected: Record<string, unknown> = {
      'interaction.taskPrompt': (interactionConfigSpec.defaults as Record<string, unknown>).taskPrompt,
      'interaction.delegationContract': (interactionConfigSpec.defaults as Record<string, unknown>).delegationContract,
      'brain.systemPrompt': (brainConfigSpec.defaults as Record<string, unknown>).systemPrompt,
    };
    for (const recipe of catalog.catalog.recipes) {
      for (const [field, value] of Object.entries(expected)) {
        expect(typeof value === 'string' && value !== '', field).toBe(true);
        // 带不带这三段随发行而定；带了就必须与注册表当前默认逐字相同（否则是漏重跑 build）
        if (recipe.values[field] === undefined) continue;
        expect(recipe.values[field], `${recipe.id} ${field}（代码默认值改了要用本发行的配方发布工具重新 build 这份目录）`).toBe(value);
      }
    }
  });

  it('源文件里的 v4 配方：当前版本无被拒字段；无壳 + 随包参考音频 + 跟随部署 + constrained_decoding + 训练四件套 + 默认开 standalone（只有随发行带配方源文件时才跑）', async () => {
    const sourcePath = path.resolve(__dirname, '..', '..', '..', 'docs', 'recipes', 'o5-recipes.source.json');
    // 配方源文件（$codeDefault 引用的那一份）是发行自带的内部数据，没有就没这条契约可校验
    if (!fs.existsSync(sourcePath)) return;
    const deps = await setup();
    const source = JSON.parse(fs.readFileSync(sourcePath, 'utf8')) as { recipes: O5RecipeEntry[] };
    const entry = source.recipes.find((recipe) => recipe.values['o5-adapter.dialect'] === 'semantic-v4')!;
    expect(entry, '源文件里应当有一条 semantic-v4 配方').toBeDefined();
    expect(entry.default).not.toBe(true);
    // {"$codeDefault":"<ns>.<key>"} 换成注册表默认值（与配方发布工具 build 时的口径一致）
    const specs: Record<string, { defaults: unknown }> = { 'o5-adapter': o5ConfigSpec, interaction: interactionConfigSpec, brain: brainConfigSpec };
    const resolve = (value: unknown): unknown => {
      const ref = (value as { $codeDefault?: unknown } | null)?.$codeDefault;
      if (typeof ref !== 'string') return value;
      const [namespace = '', ...key] = ref.split('.');
      return (specs[namespace]!.defaults as Record<string, unknown>)[key.join('.')];
    };
    const resolved = { ...entry, values: Object.fromEntries(Object.entries(entry.values).map(([field, value]) => [field, resolve(value)])) };
    expect(parseRecipeCatalog({ version: 1, recipes: [resolved] })).toMatchObject({ ok: true, warnings: [] });
    const fields = previewRecipe(resolved, deps).fields;
    expect(fields.filter((field) => field.status === 'rejected')).toEqual([]);
    // v4 默认开 standalone：全局默认关 → 预览里是 o5 组的一条「写入」（TLS 开关是安全开关，配方不写，由端点条目带）
    expect(fields.find((field) => field.path === 'o5-adapter.standaloneEnabled')).toMatchObject({ group: 'o5', current: false, next: true, status: 'write' });
    expect(entry.values['o5-adapter.tlsInsecureSkipVerify']).toBeUndefined();
    const builtin = 'builtin:ref_minicpm_signature_fix.wav';
    expect(entry.values).toMatchObject({
      'o5-adapter.dialect': 'semantic-v4',
      'o5-adapter.systemSegments': [],
      'o5-adapter.systemRefAudioPath': builtin,
      'o5-adapter.ttsPromptAudioPath': builtin,
      'o5-adapter.checkpointProfileId': '',
      'o5-adapter.unitPolicy': {},
      'o5-adapter.decodingPolicy': 'constrained_decoding',
      'o5-adapter.standaloneEnabled': true,
    });
    expect(fs.existsSync(path.resolve(__dirname, '..', 'src', 'plugins', 'o5-adapter', 'assets', builtin.slice('builtin:'.length)))).toBe(true);
    for (const key of ['delegateTaskEnabled', 'showCardEnabled', 'searchEnabled', 'calculateEnabled']) expect(entry.values[`o5-adapter.${key}`], key).toBe(true);
    for (const key of ['queryTaskProgressEnabled', 'contentBlockEnabled', 'locationEnabled', 'timeEnabled', 'cardEventEnabled', 'mapSearchEnabled', 'memoryRetrieveEnabled']) {
      expect(entry.values[`o5-adapter.${key}`], key).toBe(false);
    }
    expect(Object.keys(entry.values).filter((key) => /backendWsUrl|apikey|token|secret/i.test(key))).toEqual([]);
    // 备注要给出一条 v4 realtime 地址样例 + TLS 跳过校验的提醒。不钉具体主机 / 端点名：
    // 这条跑的是**随发行带的那份** catalog，换一个部署也该照样成立（内容断言见本文件自带的夹具用例）
    expect(entry.notes).toMatch(/wss:\/\/\S+\/v1\/realtime[\s\S]*跳过 TLS 证书校验/);
    // 旧目录那份 v4（swy 内测部署）还在备注里记了「video 模式画面读错」——那是那个部署自己的毛病，
    // 2026-12-22 重建目录换成另一个部署后不再成立，所以这里只钉与部署无关的版本下限（v4 要 0.2.24 起的客户端）。
    expect(entry.notes).toMatch(/0\.2\.23 及更早/);
  });
});

const catalogJson = (values: Record<string, unknown>) => ({ version: 1, recipes: [{ id: 'r1', label: 'R1', default: true, values }] });

function serviceDeps(base: { registry: ConfigRegistry; service: ConfigService }, options: { sources?: O5RecipeSourceConfig[]; body?: () => unknown; key?: string; context?: Partial<RecipeSourceContext> } = {}): RecipeServiceDeps {
  return {
    ...base,
    sources: () => options.sources ?? DEFAULT_RECIPE_SOURCES,
    context: (urlOverride) => ({
      o5: { backendWsUrl: '', backendToken: '', tlsInsecureSkipVerify: false },
      secretOf: () => options.key,
      httpGet: async (url) => ({ status: 200, url, body: JSON.stringify(options.body?.() ?? {}) }),
      ...(urlOverride !== undefined ? { urlOverride } : {}),
      ...options.context,
    }),
    now: () => 1_000,
  };
}

describe('来源服务', () => {
  it('来源列表：内置三项按顺序；没填端点 / 没填地址时 ready=false 并给失败码，默认选中永远可用的随包内置目录；不内置推荐目录时不出 suggestedUrls', async () => {
    const result = listRecipeSources(serviceDeps(await setup()));
    expect(result.sources.map((source) => [source.id, source.type, source.ready, source.notReadyCode])).toEqual([
      ['deployment', 'deployment', false, 'missing-endpoint'],
      ['custom-url', 'url', false, 'missing-url'],
      ['builtin', 'builtin', true, undefined],
    ]);
    // 两个外部来源都不就绪（没填端点、没填地址）→ 落到兜底那条，而不是默认选中一个用不了的来源
    expect(result.defaultSourceId).toBe('builtin');
    // 缺省不内置任何配方目录站点：url 来源不带推荐地址
    expect(result.sources[1]!.suggestedUrls).toBeUndefined();
  });

  it('关掉的来源 / 重复编号不出现；不存在的来源 → source-unknown', async () => {
    const base = await setup();
    const disabled = DEFAULT_RECIPE_SOURCES[0]!;
    const sources: O5RecipeSourceConfig[] = [
      { ...disabled, enabled: false },
      { id: 'u', label: 'U', type: 'url', enabled: true, url: 'https://a.example.com/c.json' },
      { id: 'u', label: 'U2', type: 'url', enabled: true },
    ];
    const deps = serviceDeps(base, { sources });
    expect(listRecipeSources(deps).sources.map((source) => source.label)).toEqual(['U']);
    const pulled = await pullRecipes(deps, { sourceId: disabled.id });
    expect(pulled).toMatchObject({ ok: false, failure: { code: 'source-unknown' }, recipes: [] });
  });

  it('拉取 → 预览 → 按组写入：只写勾选的组，返回各 namespace 新版本；指纹对不上 → changed 不写', async () => {
    const base = await setup();
    let values: Record<string, unknown> = {
      'o5-adapter.checkpointProfileId': 'demo_checkpoint_v1',
      'o5-adapter.systemSegments': ['壳\n'],
      'interaction.taskPrompt': '新的任务提示词',
      'brain-router.model': 'router-9b',
    };
    const deps = serviceDeps(base, { sources: [{ id: 'u', label: 'U', type: 'url', enabled: true, url: 'https://a.example.com/c.json' }], body: () => catalogJson(values) });
    const pulled = await pullRecipes(deps, { sourceId: 'u' });
    expect(pulled.ok).toBe(true);
    const recipe = pulled.recipes[0]!;
    const versionBefore = base.service.namespaceVersion('interaction');
    const applied = await applyRecipeFromSource(deps, { sourceId: 'u', recipeId: 'r1', groups: ['o5'], fingerprint: recipe.fingerprint });
    expect(applied.ok).toBe(true);
    expect(applied.written.sort()).toEqual(['o5-adapter.checkpointProfileId', 'o5-adapter.systemSegments']);
    expect(Object.keys(applied.versions)).toEqual(['o5-adapter']);
    expect(applied.skipped).toEqual(
      expect.arrayContaining([
        { path: 'interaction.taskPrompt', status: 'unselected' },
        { path: 'brain-router.model', status: 'unselected' },
      ]),
    );
    expect(base.service.get('o5-adapter', 'checkpointProfileId', '')).toBe('demo_checkpoint_v1');
    expect(base.service.namespaceVersion('interaction')).toBe(versionBefore);

    // 再写一次同一份：o5 组已经是相同值 → nothing-to-write
    const again = await applyRecipeFromSource(deps, { sourceId: 'u', recipeId: 'r1', groups: ['o5'], fingerprint: recipe.fingerprint });
    expect(again).toMatchObject({ ok: false, failure: { code: 'nothing-to-write' } });

    // 来源在预览之后变了 → changed，什么都不写
    values = { ...values, 'interaction.taskPrompt': '又改了' };
    const changed = await applyRecipeFromSource(deps, { sourceId: 'u', recipeId: 'r1', groups: ['prompts'], fingerprint: recipe.fingerprint });
    expect(changed).toMatchObject({ ok: false, failure: { code: 'changed', step: 'apply' } });
    expect(base.service.get('interaction', 'taskPrompt', '')).not.toBe('又改了');

    const missing = await applyRecipeFromSource(deps, { sourceId: 'u', recipeId: 'nope', groups: ['o5'], fingerprint: 'x' });
    expect(missing).toMatchObject({ ok: false, failure: { code: 'recipe-not-found' } });
  });

  it('多组一起写：提示词与路由器各自落版本', async () => {
    const base = await setup();
    const values = { 'interaction.taskPrompt': '任务提示词 v2', 'brain.systemPrompt': '后台提示词 v2', 'brain-router.model': 'router-9b' };
    const deps = serviceDeps(base, { sources: [{ id: 'u', label: 'U', type: 'url', enabled: true, url: 'https://a.example.com/c.json' }], body: () => catalogJson(values) });
    const pulled = await pullRecipes(deps, { sourceId: 'u' });
    const applied = await applyRecipeFromSource(deps, { sourceId: 'u', recipeId: 'r1', groups: ['prompts', 'router'], fingerprint: pulled.recipes[0]!.fingerprint });
    expect(applied.ok).toBe(true);
    expect(Object.keys(applied.versions).sort()).toEqual(['brain', 'brain-router', 'interaction']);
    expect(base.service.get('brain', 'systemPrompt', '')).toBe('后台提示词 v2');
    expect(base.service.get('brain-router', 'model', '')).toBe('router-9b');
  });
});

describe('部署自报来源', () => {
  const o5 = { backendWsUrl: 'wss://gw.example.com/expose/1/v1/realtime', backendToken: 'tok', tlsInsecureSkipVerify: false };
  const source = DEFAULT_RECIPE_SOURCES.find((item) => item.type === 'deployment')!;
  const ctx = (getter: DefaultsGetter): RecipeSourceContext => ({ o5, secretOf: () => undefined, httpGet: async () => ({ status: 500, body: '', url: '' }), deploymentGetter: getter });

  it('自报成功 → 一份默认配方（壳 / 参考音频 / TTS 音频 / profile），附部署信息', async () => {
    const getter: DefaultsGetter = async (url) =>
      url.endsWith('/api/agent_tools_v2/defaults')
        ? {
            status: 200,
            body: JSON.stringify({
              default_system: { segments: [{ kind: 'text', text: '壳\n' }, { kind: 'audio', audio: { file_path: '/data/ref.wav' } }, { kind: 'text', text: '任务' }] },
              default_tts_prompt_audio: { file_path: '/data/ref.wav' },
              checkpoint_profile_id: 'p1',
            }),
          }
        : { status: 404, body: '' };
    const outcome = await deploymentRecipeSource.fetch(source, ctx(getter));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.location).toBe('https://gw.example.com/expose/1');
    expect(outcome.catalog.recipes).toEqual([
      expect.objectContaining({
        id: DEPLOYMENT_RECIPE_ID,
        default: true,
        values: { 'o5-adapter.systemSegments': ['壳\n'], 'o5-adapter.systemRefAudioPath': '/data/ref.wav', 'o5-adapter.ttsPromptAudioPath': '/data/ref.wav', 'o5-adapter.checkpointProfileId': 'p1' },
      }),
    ]);
    expect(outcome.deployment?.recipe?.taskPrompt).toBe('任务');
  });

  it('agent_tools_v2 返回 500 → no-native-recipe（带状态码），下一步先指随包内置目录、再提自定义 URL；fc_board 的 profile 附在说明里', async () => {
    const getter: DefaultsGetter = async (url) =>
      url.endsWith('/api/agent_tools_v2/defaults') ? { status: 500, body: 'oops' } : { status: 200, body: JSON.stringify({ checkpoint_profile_id: 'p9' }) };
    const outcome = await deploymentRecipeSource.fetch(source, ctx(getter));
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure).toMatchObject({ code: 'no-native-recipe', step: 'read', params: { status: 500 } });
    expect(outcome.failure.message).toContain('agent_tools_v2 返回 HTTP 500');
    expect(outcome.failure.message).toContain('p9');
    expect(outcome.failure.nextStep).toMatch(/^请改选「随包内置示例配方」/);
    expect(outcome.failure.nextStep).toContain('「自定义 URL（JSON）」');
    expect(outcome.deployment?.fcBoard?.checkpointProfileId).toBe('p9');
  });

  it('v4 部署（/v1/info）：拉取 → 预览 → 写入 o5 组只改方言（checkpointProfileId 留空、nonSpokenScheduling 与当前值相同，不写）', async () => {
    const base = await setup();
    const info = fs.readFileSync(path.join(__dirname, 'fixtures', 'o5-v4-info-demo.json'), 'utf8');
    const getter: DefaultsGetter = async (url) => (url.endsWith('/v1/info') ? { status: 200, body: info } : { status: 404, body: '' });
    const deps = serviceDeps(base, {
      sources: [source],
      context: { o5: { backendWsUrl: 'wss://203.0.113.10:7029/e/demo-128k-300step/v1/realtime?mode=audio', backendToken: '', tlsInsecureSkipVerify: true }, deploymentGetter: getter },
    });
    const pulled = await pullRecipes(deps, { sourceId: source.id });
    expect(pulled).toMatchObject({ ok: true, deployment: { v4Info: { profileId: 'demo-profile-iter300' } } });
    const recipe = pulled.recipes[0]!;
    expect(recipe.fields.map((field) => [field.path, field.status])).toEqual([
      ['o5-adapter.dialect', 'write'],
      ['o5-adapter.checkpointProfileId', 'same'],
      ['o5-adapter.nonSpokenScheduling', 'same'],
    ]);
    const applied = await applyRecipeFromSource(deps, { sourceId: source.id, recipeId: DEPLOYMENT_RECIPE_ID, groups: ['o5'], fingerprint: recipe.fingerprint });
    expect(applied).toMatchObject({ ok: true, written: ['o5-adapter.dialect'] });
    expect(base.service.get('o5-adapter', 'dialect', '')).toBe('semantic-v4');
  });

  it('两个端点都连不上 → unreachable（不下「没有自报面」的结论）；没填端点 → missing-endpoint', async () => {
    const getter: DefaultsGetter = async () => {
      throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), { code: 'ECONNREFUSED' });
    };
    const outcome = await deploymentRecipeSource.fetch(source, ctx(getter));
    expect(outcome.ok ? '' : outcome.failure.code).toBe('unreachable');
    const empty = await deploymentRecipeSource.fetch(source, { ...ctx(getter), o5: { ...o5, backendWsUrl: '' } });
    expect(empty.ok ? '' : empty.failure.code).toBe('missing-endpoint');
  });
});
