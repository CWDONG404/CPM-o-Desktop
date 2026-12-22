/**
 * 原生配方目录：骨架校验（parseRecipeCatalog）、失败文案（给不懂代码的同学看：哪个来源、哪一步、下一步），
 * 以及**随发行带的那份**配方目录（缺失时测试失败）本身合法：配置中心默认值与首页静态目录用的都是它。
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseRecipeCatalog, RECIPE_CATALOG_MAX_RECIPES } from '../src/plugins/o5-adapter/recipe-sources/catalog';
import { HOMEPAGE_RECIPE_CATALOG_URL, certificateHint, isCertificateFailure, recipeFailure } from '../src/plugins/o5-adapter/recipe-sources/failures';

const repoRoot = path.resolve(__dirname, '..', '..', '..');
const recipe = (id: string, extra: Record<string, unknown> = {}) => ({ id, label: `配方 ${id}`, values: { 'o5-adapter.checkpointProfileId': id }, ...extra });

describe('parseRecipeCatalog', () => {
  it('合法目录：默认配方排第一，其余保持目录顺序；未知字段忽略', () => {
    const parsed = parseRecipeCatalog({ version: 1, $comment: 'x', recipes: [recipe('a'), recipe('b', { default: true, extra: 1 }), recipe('c')] });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.catalog.recipes.map((entry) => entry.id)).toEqual(['b', 'a', 'c']);
    expect(parsed.catalog.recipes[0]).not.toHaveProperty('extra');
    expect(parsed.warnings).toEqual([]);
  });

  it('不是对象 / 没有 recipes / recipes 为空 → ok=false（空目录 empty=true）', () => {
    expect(parseRecipeCatalog('x')).toMatchObject({ ok: false, empty: false });
    expect(parseRecipeCatalog([recipe('a')])).toMatchObject({ ok: false, empty: false });
    expect(parseRecipeCatalog({})).toMatchObject({ ok: false, empty: false });
    expect(parseRecipeCatalog({ recipes: [] })).toMatchObject({ ok: false, empty: true });
  });

  it('单份配方不合法 → 跳过并告警，其余照常；全部不合法 → ok=false 带逐条原因', () => {
    const parsed = parseRecipeCatalog({ recipes: [recipe('Bad ID'), recipe('good'), { id: 'novalues', label: 'x', values: {} }] });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.catalog.recipes.map((entry) => entry.id)).toEqual(['good']);
    expect(parsed.warnings).toHaveLength(2);
    expect(parsed.warnings[0]).toContain('第 1 份配方不合法');
    const none = parseRecipeCatalog({ recipes: [{ id: 'x' }] });
    expect(none.ok).toBe(false);
    if (none.ok) return;
    expect(none.errors.join('\n')).toMatch(/recipes\[0\]\.label/);
  });

  it('重复 id 只认第一份；多个 default 只认第一个', () => {
    const parsed = parseRecipeCatalog({ recipes: [recipe('a', { default: true }), recipe('a'), recipe('b', { default: true })] });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.catalog.recipes.map((entry) => [entry.id, entry.default === true])).toEqual([
      ['a', true],
      ['b', false],
    ]);
    expect(parsed.warnings.join('\n')).toMatch(/重复[\s\S]*只认第一份/);
  });

  it('超过上限的目录整体拒绝', () => {
    const recipes = Array.from({ length: RECIPE_CATALOG_MAX_RECIPES + 1 }, (_, index) => recipe(`r${index}`));
    expect(parseRecipeCatalog({ recipes }).ok).toBe(false);
  });
});

describe('目录样例（测试自带 fixture：内容断言钉这一份）', () => {
  const sample = (): unknown => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'o5-recipe-catalog-sample.json'), 'utf8'));

  it('样例目录合法、零告警；default 项唯一且排在最前', () => {
    const parsed = parseRecipeCatalog(sample());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.warnings).toEqual([]);
    expect(parsed.catalog.recipes.map((item) => item.id)).toEqual(['sample-duplex-v4', 'sample-duplex-v3', 'sample-realtime-plain']);
    expect(parsed.catalog.recipes.map((item) => item.default === true)).toEqual([true, false, false]);
  });

  it('v4 配方：方言 semantic-v4、参考音频走随包 builtin、profile / unitPolicy 跟随部署、无壳文本、默认开 standalone', () => {
    const parsed = parseRecipeCatalog(sample());
    if (!parsed.ok) throw new Error('sample catalog invalid');
    const v4 = parsed.catalog.recipes.find((item) => item.values['o5-adapter.dialect'] === 'semantic-v4')!;
    const builtin = 'builtin:ref_minicpm_signature_fix.wav';
    expect(v4.values).toMatchObject({
      'o5-adapter.systemRefAudioPath': builtin,
      'o5-adapter.ttsPromptAudioPath': builtin,
      'o5-adapter.checkpointProfileId': '',
      'o5-adapter.unitPolicy': {},
      'o5-adapter.decodingPolicy': 'constrained_decoding',
      'o5-adapter.standaloneEnabled': true,
    });
    expect(v4.values['o5-adapter.systemSegments']).toEqual([]);
    expect(v4.notes).toMatch(/独立文本通道（standalone）[\s\S]*配方默认打开 o5-adapter\.standaloneEnabled/);
  });

  it('v3 配方整条不写 standaloneEnabled（v3 不发这个通道），unitPolicy 显式给一份', () => {
    const parsed = parseRecipeCatalog(sample());
    if (!parsed.ok) throw new Error('sample catalog invalid');
    const v3 = parsed.catalog.recipes.find((item) => item.id === 'sample-duplex-v3')!;
    expect(v3.values['o5-adapter.standaloneEnabled']).toBeUndefined();
    expect(v3.values['o5-adapter.unitPolicy']).toEqual({ unit_sec: 1, decode_ms_per_step: [10] });
    expect(v3.default).not.toBe(true);
  });
});

/**
 * 随仓发布的那份目录：**只做结构 / 契约级断言**（能解析、必填齐、default 唯一且在前、不夹带凭据、
 * builtin 音频真在包里）。刻意不钉具体 id、提示词内容与 brain-router.*——那些随发行不同而不同，
 * 内容断言在上面的 fixture 里。
 */
describe('随仓发布的配方目录（结构 / 契约级）', () => {
  const catalogPath = path.join(repoRoot, 'docs', 'recipes', 'o5-recipes.catalog.json');
  const assetsDir = path.join(__dirname, '..', 'src', 'plugins', 'o5-adapter', 'assets');

  // 每个发行版都要有可读的目录。文件缺失和 JSON 损坏直接让测试失败。
  const readCatalog = (): unknown => JSON.parse(fs.readFileSync(catalogPath, 'utf8'));

  it('能解析、零告警、条数在上限内', () => {
    const parsed = parseRecipeCatalog(readCatalog());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.warnings).toEqual([]);
    expect(parsed.catalog.recipes.length).toBeGreaterThan(0);
    expect(parsed.catalog.recipes.length).toBeLessThanOrEqual(RECIPE_CATALOG_MAX_RECIPES);
  });

  it('每条都有 id / label（≤80 字）/ values 对象；id 不重复', () => {
    const parsed = parseRecipeCatalog(readCatalog());
    if (!parsed.ok) throw new Error('shipped catalog invalid');
    const ids = parsed.catalog.recipes.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const item of parsed.catalog.recipes) {
      expect(item.id, item.id).not.toBe('');
      expect(item.label.length, item.id).toBeGreaterThan(0);
      expect(item.label.length, item.id).toBeLessThanOrEqual(80);
      expect(typeof item.values === 'object' && item.values !== null, item.id).toBe(true);
    }
  });

  it('default 项恰好一条、且排在最前（界面默认选中第一条）', () => {
    const parsed = parseRecipeCatalog(readCatalog());
    if (!parsed.ok) throw new Error('shipped catalog invalid');
    const defaults = parsed.catalog.recipes.filter((item) => item.default === true);
    expect(defaults).toHaveLength(1);
    expect(parsed.catalog.recipes[0]!.default).toBe(true);
  });

  it('一条凭据都不夹带（配方只写设置项，密钥另填）', () => {
    const parsed = parseRecipeCatalog(readCatalog());
    if (!parsed.ok) throw new Error('shipped catalog invalid');
    for (const item of parsed.catalog.recipes) {
      expect(Object.keys(item.values).filter((key) => /apikey|token|secret/i.test(key)), item.id).toEqual([]);
    }
  });

  it('引用的 builtin 参考音频都真在随包资产里', () => {
    const parsed = parseRecipeCatalog(readCatalog());
    if (!parsed.ok) throw new Error('shipped catalog invalid');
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

  it('配置中心 Schema 的 recipes 默认值就是这份目录（只有随发行带 schema 时才校验）', () => {
    // 不写死某个发行的 schema 文件名：取配方目录下任一 *-o5-recipes.schema.json；
    // 一个都没有（本发行只带 catalog、不带配置中心 schema）就跳过，不是失败
    const recipesDir = path.join(repoRoot, 'docs', 'recipes');
    const schemaName = fs.existsSync(recipesDir) ? fs.readdirSync(recipesDir).find((f) => f.endsWith('-o5-recipes.schema.json')) : undefined;
    if (schemaName === undefined) return; // 本发行不带配置中心 schema：无此契约
    const schemaPath = path.join(recipesDir, schemaName);
    const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, any>;
    const catalog = readCatalog() as Record<string, any>;
    const schema = read(schemaPath);
    expect(schema.properties.recipes.default).toEqual(catalog.recipes);
    expect(schema.additionalProperties).toBe(false);
    const valueFields = schema.$defs.recipe.properties.values.properties as Record<string, any>;
    expect(valueFields['o5-adapter.standaloneEnabled']).toMatchObject({ type: 'boolean', 'x-ui': { group: 'MiniCPM-o 5.5 能力开关' } });
  });
});

describe('失败文案（中文兜底）', () => {
  it('目录连不上：点名来源与步骤、附技术细节，下一步让查地址与网络', () => {
    const failure = recipeFailure({ code: 'unreachable', step: 'connect', sourceLabel: '自定义 URL（JSON）', sourceType: 'url', params: { host: 'recipes.example.com', detail: 'getaddrinfo ENOTFOUND' } });
    expect(failure.message).toBe('「自定义 URL（JSON）」连接来源失败：连不上 recipes.example.com（getaddrinfo ENOTFOUND）');
    expect(failure.nextStep).toMatch(/检查地址和网络/);
  });

  it('部署没有原生配方接口（agent_tools_v2 500）：先指随包内置目录（每个发行版都有），再提自定义 URL，并列出要向模型侧要的字段', () => {
    const failure = recipeFailure({ code: 'no-native-recipe', step: 'read', sourceLabel: '语音模型部署自报', sourceType: 'deployment', params: { status: 500 } });
    expect(failure.message).toContain('部署没有提供原生配方接口（agent_tools_v2 返回 HTTP 500）');
    expect(failure.nextStep).toMatch(/^请改选「随包内置示例配方」/);
    expect(failure.nextStep).toContain('「自定义 URL（JSON）」');
    for (const field of ['TTS Prompt 音频路径', 'System 参考音频路径', 'System Segments', 'Checkpoint Profile ID', 'FC Unit Policy']) {
      expect(failure.nextStep).toContain(field);
    }
  });

  it('缺地址：不内置推荐目录时只说「填入地址」，不附任何站点；没开放免密钥读取时指向目录维护者', () => {
    const missing = recipeFailure({ code: 'missing-url', step: 'prepare', sourceLabel: '自定义 URL（JSON）', sourceType: 'url' }).nextStep;
    expect(missing).toContain('填入配方目录 JSON 的地址');
    // 缺省没有内置目录站点：一个地址都不该出现在文案里
    expect(HOMEPAGE_RECIPE_CATALOG_URL).toBe('');
    expect(missing).not.toMatch(/https?:\/\//);
    const notOpen = recipeFailure({ code: 'not-open', step: 'read', sourceLabel: '自定义 URL（JSON）', sourceType: 'url', target: 'app / prod / o5-recipes' });
    expect(notOpen.message).toBe('「自定义 URL（JSON）」读取配方失败：这份配方目录（app / prod / o5-recipes）还没开放免密钥读取');
    expect(notOpen.nextStep).toMatch(/联系这份目录的维护者[\s\S]*自定义 URL/);
  });

  it('要登录 / 被拒：让换一个公开可读的目录地址', () => {
    expect(recipeFailure({ code: 'auth', step: 'read', sourceLabel: '自定义 URL（JSON）', sourceType: 'url' }).nextStep).toMatch(/不需要登录/);
    expect(recipeFailure({ code: 'forbidden', step: 'read', sourceLabel: '自定义 URL（JSON）', sourceType: 'url' }).nextStep).toMatch(/公开可读/);
  });

  it('证书校验没通过：部署自报指到端点编辑器 / 分区「高级设置」里的「跳过 TLS 证书校验」（自签直说，其余证书问题不下结论）；目录来源不提这个开关', () => {
    const deployment = (detail: string) =>
      recipeFailure({ code: 'tls', step: 'connect', sourceLabel: '语音模型部署自报', sourceType: 'deployment', params: { host: '203.0.113.10:7029', detail } });
    const selfSigned = deployment('self-signed certificate DEPTH_ZERO_SELF_SIGNED_CERT');
    expect(selfSigned.message).toBe('「语音模型部署自报」连接来源失败：203.0.113.10:7029 的证书校验没通过（self-signed certificate DEPTH_ZERO_SELF_SIGNED_CERT）');
    expect(selfSigned.nextStep).toBe(
      '这是自签证书：在「设置 › 模型与端点 › 前台语音模型」编辑这条端点，勾选「跳过 TLS 证书校验」后「保存并使用」，' +
        '或打开分区「高级设置」里的同名开关；不想跳过校验就在启动时配 NODE_EXTRA_CA_CERTS=<CA 证书路径>；改好后重新拉取',
    );
    // 内网 CA / 过期 / 域名不符：不说「这是自签证书」，下一步相同
    const issuer = deployment('unable to get local issuer certificate UNABLE_TO_GET_ISSUER_CERT_LOCALLY');
    expect(issuer.nextStep).toBe(`${certificateHint('certificate has expired')}；改好后重新拉取`);
    expect(issuer.nextStep).toMatch(/^自签或内网 CA 证书：在「设置 › 模型与端点 › 前台语音模型」编辑这条端点/);
    const catalog = recipeFailure({ code: 'tls', step: 'connect', sourceLabel: '自定义 URL（JSON）', sourceType: 'url', params: { host: 'recipes.example.com' } });
    expect(catalog.nextStep).toBe('检查电脑时间与根证书；自签证书可在启动时配 NODE_EXTRA_CA_CERTS');
  });

  it('isCertificateFailure：Node 的证书类错误原文都认（自签 / 链里自签 / 内网 CA / 过期 / 域名不符），连不上 / 超时 / 鉴权 / 网关 503 不认', () => {
    for (const reason of [
      'self-signed certificate',
      'self signed certificate',
      'self-signed certificate in certificate chain SELF_SIGNED_CERT_IN_CHAIN',
      'unable to get local issuer certificate',
      'unable to verify the first certificate',
      'certificate has expired',
      "Hostname/IP does not match certificate's altnames: IP: 10.0.0.1 is not in the cert's list: ",
    ]) {
      expect(isCertificateFailure(reason), reason).toBe(true);
    }
    for (const reason of ['connect ECONNREFUSED 127.0.0.1:9000', '握手超时', 'Unexpected server response: 401', 'Unexpected server response: 503']) {
      expect(isCertificateFailure(reason), reason).toBe(false);
    }
  });
});
