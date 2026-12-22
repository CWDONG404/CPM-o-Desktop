/**
 * Realtime API v4 部署自报面（GET <端点>/v1/info，2026-10-13 semantic-v4 接入）：
 * v4 端点判定、/v1/info 解析（夹具 = 真端点 demo-128k-300step 的原样返回）、拉取分支
 * （v4 成功 / 失败分类 / 只凭地址判 v4 时退回 v3 defaults 面）、部署自报来源转配方（只写方言 /
 * checkpointProfileId 留空 / nonSpokenScheduling）与失败码映射，以及 v3 地址不读 /v1/info（不回归）。
 * 网络一律走注入 getter 或本机 http 桩，不连外网。
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENT_TOOLS_DEFAULTS_PATH, FC_BOARD_DEFAULTS_PATH, fetchNativeRecipe, type DefaultsGetter } from '../src/plugins/o5-adapter/native-recipe';
import { DEFAULT_RECIPE_SOURCES } from '../src/plugins/o5-adapter/recipe-sources/defaults';
import { deploymentRecipeSource, DEPLOYMENT_RECIPE_ID } from '../src/plugins/o5-adapter/recipe-sources/deployment';
import { describeV4Info, detectV4Endpoint, parseV4Info, v4RecipeValues, V4_INFO_PATH } from '../src/plugins/o5-adapter/recipe-sources/deployment-v4';
import type { RecipeSourceContext } from '../src/plugins/o5-adapter/recipe-sources/types';

const INFO_BODY = fs.readFileSync(path.join(__dirname, 'fixtures', 'o5-v4-info-demo.json'), 'utf8');
const V4_WS_URL = 'wss://203.0.113.10:7029/e/demo-128k-300step/v1/realtime?mode=audio';
const V4_BASE_URL = 'https://203.0.113.10:7029/e/demo-128k-300step';
const V4_INFO_URL = `${V4_BASE_URL}${V4_INFO_PATH}`;
const PROFILE = 'demo-profile-iter300';

/** 按 URL 后缀回应（或抛错）的注入 getter，顺带记录请求地址。 */
function stubGetter(responses: Record<string, { status: number; body: string } | Error>, calls: string[] = []): DefaultsGetter {
  return (url) => {
    calls.push(url);
    const matched = Object.entries(responses).find(([suffix]) => url.endsWith(suffix));
    if (matched === undefined) return Promise.reject(new Error(`unexpected url: ${url}`));
    return matched[1] instanceof Error ? Promise.reject(matched[1]) : Promise.resolve(matched[1]);
  };
}

const codeError = (code: string, message = code): Error => Object.assign(new Error(message), { code });
/** 证书问题的统一指路（测试连接 / 配方拉取 / 会话连接三处同一句）：指到端点编辑器的勾选框与分区「高级设置」的同名开关。 */
const SELF_SIGNED_HINT =
  '这是自签证书：在「设置 › 模型与端点 › 前台语音模型」编辑这条端点，勾选「跳过 TLS 证书校验」后「保存并使用」，' +
  '或打开分区「高级设置」里的同名开关；不想跳过校验就在启动时配 NODE_EXTRA_CA_CERTS=<CA 证书路径>';

const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe('detectV4Endpoint', () => {
  it('方言是 semantic-v4 → dialect（地址不论形状）；地址形如 /e/<端点名>/v1/realtime → url', () => {
    expect(detectV4Endpoint('wss://gw.example.com/v1/realtime', 'semantic-v4')).toBe('dialect');
    expect(detectV4Endpoint(V4_WS_URL)).toBe('url');
    expect(detectV4Endpoint(V4_WS_URL, 'semantic-v3')).toBe('url');
    expect(detectV4Endpoint('wss://gw.example.com/expose/1/e/demo/v1/realtime/')).toBe('url');
  });

  it('v3 / 简单协议 / 本地端点 / 非法地址 → 不是 v4', () => {
    expect(detectV4Endpoint('wss://gw.example.com/expose/850187/v1/realtime')).toBeUndefined();
    expect(detectV4Endpoint('ws://localhost:9000/ws', 'semantic-v3')).toBeUndefined();
    expect(detectV4Endpoint('wss://gw.example.com/e/v1/realtime')).toBeUndefined();
    expect(detectV4Endpoint('not a url')).toBeUndefined();
  });
});

describe('parseV4Info', () => {
  it('真端点 /v1/info：profile / SDK / checkpoint 文件 / 会话默认值 / worker 空闲数，原样 JSON 保留', () => {
    const info = parseV4Info(JSON.parse(INFO_BODY), V4_INFO_URL);
    expect(info).toMatchObject({
      infoUrl: V4_INFO_URL,
      endpoint: 'demo-128k-300step',
      protocolVersion: '4',
      realtimePath: '/e/demo-128k-300step/v1/realtime?mode=audio',
      profileId: PROFILE,
      modelFamily: 'o5',
      deploymentMode: 'tp2',
      sdkVersion: '0.0.6',
      sessionDefaults: { nonSpokenScheduling: 'quality', ttsPadProtocol: 'revised' },
      workers: { available: 8, total: 8, queueLength: 0 },
    });
    expect(info?.ptPath).toMatch(/\/demo-128k-300step\/iter_300\.pt$/);
    expect(info?.sessionDefaults.unitPolicy).toMatchObject({ unit_sec: 1, non_spoken_budgets_while_listening: [45] });
    expect(info?.raw).toEqual(JSON.parse(INFO_BODY));
    // 可写回只有三项：壳 / 参考音频 / TTS 音频 /v1/info 不报，不写
    expect(v4RecipeValues(info!)).toEqual({
      'o5-adapter.dialect': 'semantic-v4',
      'o5-adapter.checkpointProfileId': '',
      'o5-adapter.nonSpokenScheduling': 'quality',
    });
  });

  it('防御形状：模型字段平铺在 models[] 项上、没有 available_workers 时数 idle 且不在摘流的 worker', () => {
    const info = parseV4Info(
      {
        models: [{ profile_id: 'p1', session_defaults: {} }],
        workers: [{ status: 'idle' }, { status: 'idle', draining: true }, { status: 'busy' }],
      },
      'http://x/v1/info',
    );
    expect(info).toMatchObject({ profileId: 'p1', protocolVersion: '', workers: { available: 1, total: 3, queueLength: 0 }, sessionDefaults: {} });
    expect(v4RecipeValues(info!)).toEqual({ 'o5-adapter.dialect': 'semantic-v4', 'o5-adapter.checkpointProfileId': '' });
  });

  it('部署报的协议版本不是 4：不建议切方言；形状不认识（非对象 / 无 protocol_version 且无 profile）→ undefined', () => {
    const v3ish = parseV4Info({ protocol_version: '3', models: [{ model: { profile_id: 'p3' } }] }, 'http://x/v1/info');
    expect(v4RecipeValues(v3ish!)).toEqual({ 'o5-adapter.checkpointProfileId': '' });
    expect(describeV4Info(v3ish!)).toContain('协议版本是 3、不是 4，后端协议不改');
    expect(describeV4Info(v3ish!)).not.toContain('后端协议 semantic-v4');
    for (const json of [{}, [], 'text', null, { models: [] }, { error: 'not found' }]) {
      expect(parseV4Info(json, 'http://x/v1/info')).toBeUndefined();
    }
  });
});

describe('fetchNativeRecipe：v4 部署读 /v1/info', () => {
  it('地址形如 /e/<端点名>/v1/realtime：只读 <端点>/v1/info（去掉查询串），不碰 v3 defaults 面', async () => {
    const calls: string[] = [];
    const result = await fetchNativeRecipe({ backendWsUrl: V4_WS_URL, getter: stubGetter({ [V4_INFO_PATH]: { status: 200, body: INFO_BODY } }, calls) });
    expect(calls).toEqual([V4_INFO_URL]);
    expect(result).toMatchObject({ ok: true, baseUrl: V4_BASE_URL, v4Info: { profileId: PROFILE, sdkVersion: '0.0.6' } });
    expect(result.recipe).toBeUndefined();
    expect(result.fcBoard).toBeUndefined();
    expect(result.detail).toContain(`部署报 ${PROFILE}，供核对`);
    expect(result.detail).toContain('后端协议 semantic-v4');
    expect(result.detail).toContain('空闲 worker 8/8（排队 0）');
  });

  it('方言 semantic-v4 时不看地址形状；/v1/info 404 → ok=false + 分类失败，不退回 v3 面', async () => {
    const calls: string[] = [];
    const result = await fetchNativeRecipe({
      backendWsUrl: 'wss://gw.example.com/v1/realtime',
      dialect: 'semantic-v4',
      getter: stubGetter({ [V4_INFO_PATH]: { status: 404, body: 'not found' } }, calls),
    });
    expect(calls).toEqual(['https://gw.example.com/v1/info']);
    expect(result.ok).toBe(false);
    expect(result.v4InfoFailure).toEqual({ kind: 'http', url: 'https://gw.example.com/v1/info', status: 404, detail: 'HTTP 404' });
    expect(result.unreachable).toBeUndefined();
    expect(result.detail).toContain('/e/<端点名>/v1/realtime');
  });

  it('失败分类：自签证书 → tls（指到端点编辑器 / 分区高级设置里的「跳过 TLS 证书校验」）；超时 / 连不上 → timeout / network；非 JSON / 结构不认识', async () => {
    const run = (response: { status: number; body: string } | Error) =>
      fetchNativeRecipe({ backendWsUrl: V4_WS_URL, getter: stubGetter({ [V4_INFO_PATH]: response }) });
    const tls = await run(codeError('DEPTH_ZERO_SELF_SIGNED_CERT', 'self-signed certificate'));
    expect(tls).toMatchObject({ ok: false, unreachable: true, v4InfoFailure: { kind: 'tls', url: V4_INFO_URL } });
    expect(tls.detail).toBe(
      `该 v4 部署的证书校验没通过（GET ${V4_INFO_URL}：连接失败：self-signed certificate DEPTH_ZERO_SELF_SIGNED_CERT）——${SELF_SIGNED_HINT}；改好后重新拉取`,
    );
    expect(tls.detail).toContain('self-signed certificate');
    expect((await run(codeError('ETIMEDOUT'))).v4InfoFailure?.kind).toBe('timeout');
    expect((await run(new AggregateError([codeError('ECONNREFUSED'), codeError('ETIMEDOUT')], ''))).v4InfoFailure?.kind).toBe('network');
    const refused = await run(codeError('ECONNREFUSED', 'connect ECONNREFUSED 203.0.113.10:7029'));
    expect(refused).toMatchObject({ unreachable: true, v4InfoFailure: { kind: 'network' } });
    expect(refused.detail).toContain('测试连接');
    // 只凭地址判 v4 时，部署在线但读不出 /v1/info 会退回 v3 面——这里用方言钉住 v4 分支
    const pinned = (body: string) => fetchNativeRecipe({ backendWsUrl: V4_WS_URL, dialect: 'semantic-v4', getter: stubGetter({ [V4_INFO_PATH]: { status: 200, body } }) });
    expect((await pinned('<html>登录页</html>')).v4InfoFailure?.kind).toBe('not-json');
    expect((await pinned('{"error":"x"}')).v4InfoFailure).toMatchObject({ kind: 'shape' });
  });

  it('只凭地址判成 v4、部署在线却没有 /v1/info：退回 v3 defaults 面照常解析，说明里注明先试过 v4', async () => {
    const calls: string[] = [];
    const agentTools = JSON.stringify({
      default_system: { segments: [{ kind: 'text', text: '壳\n' }, { kind: 'audio', audio: { file_path: '/ref.wav' } }, { kind: 'text', text: '任务' }] },
      checkpoint_profile_id: 'p-v3',
    });
    const result = await fetchNativeRecipe({
      backendWsUrl: V4_WS_URL,
      getter: stubGetter(
        {
          [V4_INFO_PATH]: { status: 404, body: '' },
          [AGENT_TOOLS_DEFAULTS_PATH]: { status: 200, body: agentTools },
          [FC_BOARD_DEFAULTS_PATH]: { status: 404, body: '' },
        },
        calls,
      ),
    });
    expect(calls).toEqual([V4_INFO_URL, `${V4_BASE_URL}${AGENT_TOOLS_DEFAULTS_PATH}`, `${V4_BASE_URL}${FC_BOARD_DEFAULTS_PATH}`]);
    expect(result).toMatchObject({ ok: true, recipe: { shellSegments: ['壳\n'], checkpointProfileId: 'p-v3' } });
    expect(result.v4Info).toBeUndefined();
    expect(result.v4InfoFailure).toBeUndefined();
    expect(result.detail).toContain(`先按 v4 读 ${V4_INFO_URL}：HTTP 404，已改按 v3 defaults 面读取`);
  });

  it('v3 地址（含方言 semantic-v3）不读 /v1/info，照旧只读两个 defaults 面', async () => {
    const calls: string[] = [];
    await fetchNativeRecipe({
      backendWsUrl: 'wss://gw.example.com/expose/850187/v1/realtime',
      dialect: 'semantic-v3',
      getter: stubGetter({ [AGENT_TOOLS_DEFAULTS_PATH]: { status: 404, body: '' }, [FC_BOARD_DEFAULTS_PATH]: { status: 404, body: '' } }, calls),
    });
    expect(calls.sort()).toEqual([
      `https://gw.example.com/expose/850187${AGENT_TOOLS_DEFAULTS_PATH}`,
      `https://gw.example.com/expose/850187${FC_BOARD_DEFAULTS_PATH}`,
    ]);
  });

  it('缺省 getter 对本机 http 桩真实发请求：ws 地址 → http://…/e/<端点名>/v1/info', async () => {
    const seen: string[] = [];
    const server = http.createServer((req, res) => {
      seen.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(INFO_BODY);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const port = (server.address() as AddressInfo).port;
    const result = await fetchNativeRecipe({ backendWsUrl: `ws://127.0.0.1:${port}/e/demo-128k-300step/v1/realtime?mode=audio`, timeoutMs: 2_000 });
    expect(seen).toEqual(['/e/demo-128k-300step/v1/info']);
    expect(result.ok).toBe(true);
    expect(result.v4Info?.profileId).toBe(PROFILE);
  });

  // MiniCPM-o 5.5 网关的渠道池按渠道回答 /v1/info（判据与建连一致）：不带 Key = 通用渠道、探渠道池一律 404，
  // 所以配了 Token 就必须带上，否则选了渠道池之后「拉取原生配方」必然拿到 404
  it('/v1/info 带上 Authorization: Bearer（配了 Token）；没 Token 时不带这个头', async () => {
    const seen: Array<string | undefined> = [];
    const server = http.createServer((req, res) => {
      seen.push(req.headers.authorization);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(INFO_BODY);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const port = (server.address() as AddressInfo).port;
    const wsUrl = `ws://127.0.0.1:${port}/e/demo-128k-300step/v1/realtime?mode=audio`;

    const withToken = await fetchNativeRecipe({ backendWsUrl: wsUrl, dialect: 'semantic-v4', headers: { Authorization: 'Bearer demo_channel_key' }, timeoutMs: 2_000 });
    expect(withToken.ok).toBe(true);
    await fetchNativeRecipe({ backendWsUrl: wsUrl, dialect: 'semantic-v4', timeoutMs: 2_000 });
    expect(seen).toEqual(['Bearer demo_channel_key', undefined]);
  });
});

describe('部署自报来源：v4 部署', () => {
  const source = DEFAULT_RECIPE_SOURCES.find((item) => item.type === 'deployment')!;
  const ctx = (getter: DefaultsGetter, dialect?: string): RecipeSourceContext => ({
    o5: { backendWsUrl: V4_WS_URL, backendToken: '', tlsInsecureSkipVerify: true, ...(dialect !== undefined ? { dialect } : {}) },
    secretOf: () => undefined,
    httpGet: async () => ({ status: 500, body: '', url: '' }),
    deploymentGetter: getter,
  });

  it('/v1/info 通 → 一份默认配方：只写方言 / checkpointProfileId 留空 / nonSpokenScheduling，备注指向配方来源列表（不点名具体来源）', async () => {
    const outcome = await deploymentRecipeSource.fetch(source, ctx(stubGetter({ [V4_INFO_PATH]: { status: 200, body: INFO_BODY } })));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.location).toBe(V4_BASE_URL);
    const [entry] = outcome.catalog.recipes;
    expect(outcome.catalog.recipes).toHaveLength(1);
    expect(entry).toMatchObject({ id: DEPLOYMENT_RECIPE_ID, default: true });
    expect(entry?.values).toEqual({
      'o5-adapter.dialect': 'semantic-v4',
      'o5-adapter.checkpointProfileId': '',
      'o5-adapter.nonSpokenScheduling': 'quality',
    });
    expect(entry?.description).toContain(PROFILE);
    expect(entry?.notes).toContain('配方来源列表');
    // 失败 / 备注指路一律不点名某个具体来源（某些发行里那个来源压根没注册，§6）：
    // 判据按「来源显示名」的形状收，不写死任何一个来源的名字。
    expect(entry?.notes).not.toMatch(/Hub/i);
    expect(entry?.notes).toContain('builtin:ref_minicpm_signature_fix.wav');
    expect(outcome.deployment).toMatchObject({ baseUrl: V4_BASE_URL, v4Info: { profileId: PROFILE, workers: { available: 8, total: 8 } } });
    expect(outcome.deployment?.recipe).toBeUndefined();
  });

  it('方言从读取上下文透传：semantic-v4 + 普通地址也读 /v1/info', async () => {
    const calls: string[] = [];
    const getter = stubGetter({ [V4_INFO_PATH]: { status: 200, body: INFO_BODY } }, calls);
    const base = ctx(getter, 'semantic-v4');
    const outcome = await deploymentRecipeSource.fetch(source, { ...base, o5: { ...base.o5, backendWsUrl: 'wss://gw.example.com/v1/realtime' } });
    expect(calls).toEqual(['https://gw.example.com/v1/info']);
    expect(outcome.ok).toBe(true);
  });

  it('读 /v1/info 失败 → 复用既有失败码（证书 / 超时 / 连不上 / 状态码 / 非 JSON / 结构不认识），技术细节附 /v1/info 地址', async () => {
    const failureOf = async (response: { status: number; body: string } | Error) => {
      const outcome = await deploymentRecipeSource.fetch(source, ctx(stubGetter({ [V4_INFO_PATH]: response }), 'semantic-v4'));
      expect(outcome.ok).toBe(false);
      if (outcome.ok) throw new Error('unreachable');
      expect(outcome.deployment?.v4Info).toBeUndefined();
      return outcome.failure;
    };
    const tls = await failureOf(codeError('DEPTH_ZERO_SELF_SIGNED_CERT', 'self-signed certificate'));
    expect(tls).toMatchObject({ code: 'tls', step: 'connect', params: { host: '203.0.113.10:7029', url: V4_INFO_URL } });
    expect(tls.nextStep).toBe(`${SELF_SIGNED_HINT}；改好后重新拉取`);
    expect(tls.params?.detail).toContain(`GET ${V4_INFO_URL}`);
    expect(await failureOf(codeError('ETIMEDOUT'))).toMatchObject({ code: 'timeout', step: 'connect', params: { timeoutMs: 8_000 } });
    expect(await failureOf(codeError('ECONNREFUSED'))).toMatchObject({ code: 'unreachable', step: 'connect' });
    const missing = await failureOf({ status: 404, body: '' });
    expect(missing).toMatchObject({ code: 'http-status', step: 'read', params: { status: 404 } });
    expect(missing.params?.detail).toContain('<端点>/v1/info');
    expect(missing.nextStep).toContain('/e/<端点名>/v1/realtime');
    expect(await failureOf({ status: 200, body: '<html></html>' })).toMatchObject({ code: 'not-json', step: 'read' });
    const shape = await failureOf({ status: 200, body: '{"error":"x"}' });
    expect(shape).toMatchObject({ code: 'bad-response', step: 'validate' });
    expect(shape.message).toContain('部署自报面的返回结构不认识');
  });
});
