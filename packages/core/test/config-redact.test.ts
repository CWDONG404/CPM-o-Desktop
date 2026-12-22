/**
 * 配置脱敏纯函数（config-redact.ts）单测：
 * ① 注册表 secret 键 → ""；② 键名形似凭据的字符串值（含嵌套数组/对象）→ ""；
 * ③ 值形似凭据（sk- / JWT / Bearer / gh*_ / xox*- / AKIA）→ 整串 ""，
 *    以及 registerSecretValuePattern 登记的自定义前缀（本发行自带的那几条见 config-redact-extra.test.ts）；
 * ④ URL userinfo 与敏感查询参数被删、URL 其余部分原样保留；⑤ 本机用户目录 / 邮箱只进 warnings；
 * 不误伤普通文本 / 普通 URL / 数字型 token 预算；redactions / warnings 里绝无原值；原树不被改写。
 * 另测导出树（changed / non-default / all 三种口径、--set 强制 / --exclude 排除、锁定项不出、字典序）、
 * --set 参数解析与导出文档（$comment 等说明项）。
 */
import { describe, expect, it } from 'vitest';
import {
  buildConfigExportDocument,
  buildConfigExportTree,
  configValueEquals,
  isSensitiveKeyName,
  parseConfigSetArg,
  redactConfigTree,
  registerSecretValuePattern,
} from '../src/services/config-redact';

// 测试夹具里的「密钥」均为伪造值（形似真密钥即可触发规则）
const FAKE_SK = 'sk-abcdefghijklmnopqrstuvwx0123';
const FAKE_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJkZW1vLXVzZXIifQ.c2lnbmF0dXJlLXZhbHVl';
const FAKE_GH = `ghp_${'A1b2C3d4E5'.repeat(3)}`;
const FAKE_SLACK = 'xoxb-1234-5678-abcdefgh';
const FAKE_AWS = 'AKIAABCDEFGHIJKLMNOP';
// 自定义前缀（registerSecretValuePattern 的被测对象；本发行自带哪几条与这里无关）
const CUSTOM_PREFIX_PATTERN = /(?<![A-Za-z0-9])demo_pat_[A-Za-z0-9_-]{16,}/;
const FAKE_CUSTOM = 'demo_pat_abcdefghijklmnop1234';

function allText(value: unknown): string {
  return JSON.stringify(value);
}

describe('redactConfigTree', () => {
  it('① 注册表 secret 键抹为空串；本就空的不记；非 secret 同名键不受规则①影响', () => {
    const input = { brain: { apiKey: 'plain-looking-secret', model: 'gpt' }, 'o5-adapter': { backendToken: '' } };
    const { tree, redactions } = redactConfigTree(input, { secretKeys: ['brain.apiKey', 'o5-adapter.backendToken'] });
    expect(tree.brain).toEqual({ apiKey: '', model: 'gpt' });
    expect(tree['o5-adapter']).toEqual({ backendToken: '' });
    expect(redactions).toEqual(['brain.apiKey']);
    expect(input.brain.apiKey).toBe('plain-looking-secret'); // 原树不动
  });

  it('② 键名形似凭据的字符串值抹空（含 mcp.servers[].authHeader、嵌套对象）；数字/布尔不动', () => {
    const { tree, redactions } = redactConfigTree({
      interaction: { amapJsApiKey: 'amap-browser-key', amapJsSecurityCode: 'amap-code', frontendTextMaxChars: 200 },
      mcp: {
        servers: [
          { name: 'serp', url: 'https://llm.example.com/mcp?mcp=serp', enabled: true, authHeader: 'custom-header-value' },
          { name: 'plain', url: 'https://llm.example.com/mcp?mcp=plain', enabled: false },
        ],
      },
      memory: { l1TokenBudget: 4096 },
      custom: { credentials: { user: 'alice', port: 22 }, cookies: ['a=1', 'b=2'], password: 'hunter2', passwd: 'x' },
    });
    expect(tree.interaction).toEqual({ amapJsApiKey: '', amapJsSecurityCode: '', frontendTextMaxChars: 200 });
    expect((tree.mcp as { servers: Array<Record<string, unknown>> }).servers).toEqual([
      { name: 'serp', url: 'https://llm.example.com/mcp?mcp=serp', enabled: true, authHeader: '' },
      { name: 'plain', url: 'https://llm.example.com/mcp?mcp=plain', enabled: false },
    ]);
    expect(tree.memory).toEqual({ l1TokenBudget: 4096 });
    expect(tree.custom).toEqual({ credentials: { user: '', port: 22 }, cookies: ['', ''], password: '', passwd: '' });
    expect(redactions).toEqual([
      'interaction.amapJsApiKey',
      'interaction.amapJsSecurityCode',
      'mcp.servers[0].authHeader',
      'custom.credentials.user',
      'custom.cookies[0]',
      'custom.cookies[1]',
      'custom.password',
      'custom.passwd',
    ]);
  });

  it('② 环境变量表（agent-runner.profiles.<档位>.env）下的值不论键名一律抹空；同档位其余字段不动', () => {
    const { tree, redactions } = redactConfigTree({
      'agent-runner': {
        profiles: {
          codex: { enabled: true, env: { OPENAI_BASE_URL: 'https://gw.example.com/v1', OPENAI_API_KEY: 'k-123' }, model: 'gpt-x' },
        },
      },
    });
    expect(tree['agent-runner']).toEqual({
      profiles: { codex: { enabled: true, env: { OPENAI_BASE_URL: '', OPENAI_API_KEY: '' }, model: 'gpt-x' } },
    });
    expect(redactions).toEqual(['agent-runner.profiles.codex.env.OPENAI_BASE_URL', 'agent-runner.profiles.codex.env.OPENAI_API_KEY']);
  });

  it('③ 值形似凭据（任意键名、任意深度）整串抹空', () => {
    const samples = {
      a: FAKE_SK,
      c: FAKE_JWT,
      d: 'Bearer abcDEF123456',
      e: FAKE_GH,
      f: FAKE_SLACK,
      g: FAKE_AWS,
    };
    const { tree, redactions } = redactConfigTree({ misc: { ...samples, nested: [{ note: `key is ${FAKE_SK}` }] } });
    expect(tree.misc).toEqual({ a: '', c: '', d: '', e: '', f: '', g: '', nested: [{ note: '' }] });
    expect(redactions).toEqual([...Object.keys(samples).map((key) => `misc.${key}`), 'misc.nested[0].note']);
  });

  it('③ 自定义前缀：登记前原样放行，登记后整串抹空（本发行自带的前缀走同一条路）', () => {
    const input = { misc: { token: `前缀 ${FAKE_CUSTOM} 后缀` } };
    // 登记前：不形似任何通用凭据形态，原样保留（键名 token 命中规则②，所以这里换个普通键名验规则③）
    const before = redactConfigTree({ misc: { note: input.misc.token } });
    expect(before.tree.misc).toEqual({ note: `前缀 ${FAKE_CUSTOM} 后缀` });
    expect(before.redactions).toEqual([]);

    registerSecretValuePattern(CUSTOM_PREFIX_PATTERN);
    const after = redactConfigTree({ misc: { note: input.misc.token } });
    expect(after.tree.misc).toEqual({ note: '' });
    expect(after.redactions).toEqual(['misc.note']);

    // 幂等：同一条判据重复登记不会重复生效 / 不报错
    registerSecretValuePattern(CUSTOM_PREFIX_PATTERN);
    expect(redactConfigTree({ misc: { note: FAKE_CUSTOM } }).redactions).toEqual(['misc.note']);
  });

  it('④ URL：去掉 userinfo 与敏感查询参数，其余部分（含普通参数 / 片段 / 编码）原样保留', () => {
    const { tree, redactions } = redactConfigTree({
      'o5-adapter': {
        backendWsUrl: 'wss://gw.example.com/job/1/expose/v1/realtime?token=abc123&mode=duplex',
        mirrorUrl: 'https://alice:s3cr3t@mirror.example.com:8443/path/%E4%B8%AD?x=1#frag',
        signedUrl: 'https://obs.example.com/obj?X-Amz-Signature=deadbeef&X-Amz-Credential=AK%2F1&keep=%20ok',
        apiUrl: 'https://api.example.com/v1?api_key=zzz',
        prompt: '请访问 https://docs.example.com/guide?auth=zzz&lang=zh 获取说明',
      },
    });
    expect(tree['o5-adapter']).toEqual({
      backendWsUrl: 'wss://gw.example.com/job/1/expose/v1/realtime?mode=duplex',
      mirrorUrl: 'https://mirror.example.com:8443/path/%E4%B8%AD?x=1#frag',
      signedUrl: 'https://obs.example.com/obj?keep=%20ok',
      apiUrl: 'https://api.example.com/v1',
      prompt: '请访问 https://docs.example.com/guide?lang=zh 获取说明',
    });
    expect(redactions).toEqual([
      'o5-adapter.backendWsUrl（URL 已去掉查询参数 token）',
      'o5-adapter.mirrorUrl（URL 已去掉账号密码（userinfo））',
      'o5-adapter.signedUrl（URL 已去掉查询参数 X-Amz-Signature、查询参数 X-Amz-Credential）',
      'o5-adapter.apiUrl（URL 已去掉查询参数 api_key）',
      'o5-adapter.prompt（URL 已去掉查询参数 auth）',
    ]);
  });

  it('⑤ 本机用户目录 / 邮箱只进 warnings，不改值', () => {
    const input = {
      'o5-adapter': { ttsPromptAudioPath: '/Users/alice/o5/ref.wav', note: '联系 alice@example.com' },
      recording: { dir: '/home/bob/rec/' },
    };
    const { tree, redactions, warnings } = redactConfigTree(input);
    expect(tree).toEqual(input);
    expect(redactions).toEqual([]);
    expect(warnings).toEqual([
      'o5-adapter.ttsPromptAudioPath：含本机用户目录路径（/Users/… 或 /home/…），换机器后可能不存在',
      'o5-adapter.note：含邮箱地址，分享前确认',
      'recording.dir：含本机用户目录路径（/Users/… 或 /home/…），换机器后可能不存在',
    ]);
  });

  it('不误伤：普通文本 / 普通 URL / 说明性 Bearer / 占位符 / 数字 token 预算 / 部署机共享路径', () => {
    const input = {
      brain: {
        endpoint: 'https://llm.ea.example.com/v1',
        model: 'deepseek-v4-pro-0813',
        taskId: 'subtask-0123456789abcdefghij',
        systemPrompt: '你是后台大脑。调用接口时请求头带 Bearer 认证（Bearer <token>），token 预算不超过 4096，别泄露 secret。',
        maxTokens: 4096,
      },
      mcp: { servers: [{ name: 'ragit', url: 'https://llm.example.com/mcp/?mcp=ragit-serp&keyword=foo', enabled: true }] },
      'o5-adapter': { ttsPromptAudioPath: '/user/demo/o5_fc_v3_deploy/assets/ref.wav', dialect: 'semantic-v3' },
      tools: { switchOverrides: { web_search: { frontend: false, background: true, skill: true } } },
    };
    const { tree, redactions, warnings } = redactConfigTree(input);
    expect(tree).toEqual(input);
    expect(redactions).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it('redactions / warnings 里绝无原值；namespace 值不是对象时原样保留', () => {
    const { tree, redactions, warnings } = redactConfigTree(
      {
        brain: { apiKey: FAKE_SK, webhook: `https://x.example.com/?token=${FAKE_GH}`, home: '/Users/alice/x' },
        weird: 'not-an-object' as unknown as Record<string, unknown>,
      },
      { secretKeys: ['brain.apiKey'] },
    );
    expect(tree.weird).toBe('not-an-object');
    const report = allText([redactions, warnings]);
    for (const secret of [FAKE_SK, FAKE_GH, 'alice']) expect(report).not.toContain(secret);
    expect(allText(tree)).not.toContain(FAKE_SK);
    expect(allText(tree)).not.toContain(FAKE_GH);
  });

  it('isSensitiveKeyName 覆盖常见凭据键名，不误报普通键名', () => {
    for (const name of ['apiKey', 'api_key', 'backendToken', 'authHeader', 'Authorization', 'clientSecret', 'privateKey', 'amapJsSecurityCode', 'cookie', 'credential', 'password']) {
      expect(isSensitiveKeyName(name)).toBe(true);
    }
    for (const name of ['endpoint', 'model', 'systemPrompt', 'authorName', 'keyword', 'enabled']) {
      expect(isSensitiveKeyName(name)).toBe(false);
    }
  });
});

describe('buildConfigExportTree / parseConfigSetArg / buildConfigExportDocument', () => {
  const specs = [
    {
      namespace: 'zeta',
      fields: [
        { key: 'b', defaultValue: 1 },
        { key: 'a', defaultValue: { x: 1, y: [1, 2] } },
        { key: 'stale', defaultValue: 'new-default' },
      ],
    },
    {
      namespace: 'alpha',
      fields: [
        { key: 'locked', defaultValue: 'v3', locked: true },
        { key: 'mode', defaultValue: 'mock' },
        { key: 'list', defaultValue: [] as unknown[] },
        { key: 'extra', defaultValue: 0 },
      ],
    },
  ];
  // changed = 用户改过（DB version>1 / 文件提供）；stale = 早年种子（version=1）且代码默认已变
  const entries: Record<string, { value?: unknown; changed?: boolean }> = {
    'zeta.a': { value: { y: [1, 2], x: 1 }, changed: true }, // 改过但仅键序不同 → 等于默认
    'zeta.b': { value: 2, changed: true },
    'zeta.stale': { value: 'old-seed-default', changed: false },
    'alpha.locked': { value: 'v9', changed: true },
    'alpha.mode': { value: 'core', changed: true },
    'alpha.list': { value: [], changed: false },
  };
  const entryOf = (ns: string, key: string) => entries[`${ns}.${key}`];

  it('默认口径 changed：只收改过且 ≠ 默认值的键（陈旧种子不出、对象键序无关）；锁定项不出；ns 字典序', () => {
    const tree = buildConfigExportTree(specs, entryOf);
    expect(Object.keys(tree)).toEqual(['alpha', 'zeta']);
    expect(tree).toEqual({ alpha: { mode: 'core' }, zeta: { b: 2 } });
  });

  it('non-default 旧口径含陈旧种子；all 含全部非锁定键且键按注册顺序', () => {
    expect(buildConfigExportTree(specs, entryOf, { mode: 'non-default' })).toEqual({
      alpha: { mode: 'core' },
      zeta: { b: 2, stale: 'old-seed-default' },
    });
    const all = buildConfigExportTree(specs, entryOf, { mode: 'all' });
    expect(all).toEqual({
      alpha: { mode: 'core', list: [], extra: 0 },
      zeta: { b: 2, a: { y: [1, 2], x: 1 }, stale: 'old-seed-default' },
    });
    expect(Object.keys(all.zeta!)).toEqual(['b', 'a', 'stale']);
    expect(configValueEquals({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1 })).toBe(true);
    expect(configValueEquals([1, 2], [2, 1])).toBe(false);
  });

  it('forced（--set）无视口径直接出；excluded（--exclude）一律不出；锁定项 forced 也不出', () => {
    const tree = buildConfigExportTree(specs, (ns, key) => {
      if (`${ns}.${key}` === 'alpha.extra') return { value: 0, forced: true }; // 与默认相同也出
      if (`${ns}.${key}` === 'zeta.b') return { excluded: true };
      if (`${ns}.${key}` === 'alpha.locked') return { value: 'v9', forced: true };
      return entryOf(ns, key);
    });
    expect(tree).toEqual({ alpha: { mode: 'core', extra: 0 } });
  });

  it('parseConfigSetArg：值按 JSON 解析，失败按原字符串；形状不对返回 undefined', () => {
    expect(parseConfigSetArg('brain.maxRounds=200')).toEqual({ namespace: 'brain', key: 'maxRounds', value: 200 });
    expect(parseConfigSetArg('brain.model=deepseek-v4-pro')).toEqual({ namespace: 'brain', key: 'model', value: 'deepseek-v4-pro' });
    expect(parseConfigSetArg('o5-adapter.systemSegments=["壳","段"]')).toEqual({
      namespace: 'o5-adapter',
      key: 'systemSegments',
      value: ['壳', '段'],
    });
    expect(parseConfigSetArg('interaction.mode="core"')).toMatchObject({ value: 'core' });
    expect(parseConfigSetArg('brain.enabled=false')).toMatchObject({ value: false });
    expect(parseConfigSetArg('brain.endpoint=https://x.example.com/v1?a=b')).toMatchObject({
      key: 'endpoint',
      value: 'https://x.example.com/v1?a=b',
    });
    expect(parseConfigSetArg('brain.note=')).toMatchObject({ value: '' });
    expect(parseConfigSetArg('brain')).toBeUndefined();
    expect(parseConfigSetArg('brain=1')).toBeUndefined();
    expect(parseConfigSetArg('=1')).toBeUndefined();
    expect(parseConfigSetArg('brain.=1')).toBeUndefined();
  });

  it('导出文档：$comment 在最前（口径 / 放置路径 / 优先级 / 密钥需自填 / 留空不锁设置页），$redacted / $warnings 只在非空时出现', () => {
    const document = buildConfigExportDocument(
      { brain: { apiKey: '' } },
      { redactions: ['brain.apiKey'], warnings: [], exportedAt: '2026-09-28T00:00:00.000Z' },
    );
    expect(Object.keys(document)).toEqual(['$comment', '$redacted', 'brain']);
    const comment = String(document.$comment);
    expect(comment).toContain('只含改过');
    expect(comment).toContain('~/.cpm-harness/config.json');
    expect(comment).toContain('CPM_CONFIG_FILE');
    expect(comment).toContain('配置文件 > 设置页 > 代码默认值');
    expect(comment).toContain('自行填写');
    expect(comment).toContain('密钥留空（""）不会锁定设置页，可在文件里填，也可在设置页填');
    expect(comment).toContain('2026-09-28T00:00:00.000Z');
    expect(document.$redacted).toEqual(['brain.apiKey']);

    const full = buildConfigExportDocument({}, { redactions: [], warnings: ['x：含邮箱地址，分享前确认'], secretsIncluded: true, mode: 'all' });
    expect(Object.keys(full)).toEqual(['$comment', '$warnings']);
    expect(String(full.$comment)).toContain('含明文密钥');
    expect(String(full.$comment)).toContain('含全部可配置项');
    expect(String(buildConfigExportDocument({}, { redactions: [], warnings: [], mode: 'non-default' }).$comment)).toContain(
      '只含与代码默认值不同的项',
    );
  });
});

describe('redactConfigTree × 「模型与端点」已保存列表（json 数组里的凭据按键名抹掉）', () => {
  it('o5-adapter.savedEndpoints[].backendToken / brain.savedModels[].apiKey → ""，其它字段原样；没带凭据的条目不记；原树不动', () => {
    const withToken = {
      id: 've_a',
      label: 'A',
      backendWsUrl: 'wss://o5.example.com/ws',
      backendToken: 'plain-backend-pass-0123',
      dialect: 'semantic-v3',
      createdAt: 1,
      updatedAt: 1,
    };
    const withoutToken = { id: 've_b', label: 'B', backendWsUrl: 'ws://10.0.0.8:9000/ws', createdAt: 2, updatedAt: 2 };
    const withKey = {
      id: 'bm_a',
      label: 'A',
      provider: 'deepseek',
      endpoint: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      apiKey: 'plain-key-0123',
      createdAt: 1,
      updatedAt: 1,
    };
    const input = { 'o5-adapter': { savedEndpoints: [withToken, withoutToken] }, brain: { savedModels: [withKey] } };
    const { tree, redactions, warnings } = redactConfigTree(input);
    expect(tree['o5-adapter']?.savedEndpoints).toEqual([{ ...withToken, backendToken: '' }, withoutToken]);
    expect(tree.brain?.savedModels).toEqual([{ ...withKey, apiKey: '' }]);
    expect(redactions).toEqual(['o5-adapter.savedEndpoints[0].backendToken', 'brain.savedModels[0].apiKey']);
    expect(warnings).toEqual([]);
    expect(allText({ tree, redactions })).not.toContain('plain-backend-pass');
    expect(allText({ tree, redactions })).not.toContain('plain-key');
    expect(withToken.backendToken).toBe('plain-backend-pass-0123');
    expect(withKey.apiKey).toBe('plain-key-0123');
  });
});
