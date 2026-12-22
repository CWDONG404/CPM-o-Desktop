/**
 * 部署原生配方拉取单测（2026-09-02 排障定案：MiniCPM-o-Demo 系网关部署在 HTTP 面自报配方）。
 *
 * 覆盖：backendWsUrl → expose HTTP 基址推导、agent_tools_v2/fc_board defaults 的防御性解析
 * （kind/type 两写法、音频路径嵌套/平铺、task_only 单 text 段）、拉取组合语义
 * （双通 / 仅 fc_board / 双 404 指路 / URL 非法）。真实网络走测试接缝 getter 注入。
 */
import { describe, expect, it } from 'vitest';
import {
  AGENT_TOOLS_DEFAULTS_PATH,
  FC_BOARD_DEFAULTS_PATH,
  deriveDefaultsBaseUrl,
  fetchNativeRecipe,
  parseAgentToolsDefaults,
  parseFcBoardDefaults,
  type DefaultsGetter,
} from '../src/plugins/o5-adapter/native-recipe';

describe('deriveDefaultsBaseUrl', () => {
  it('wss → https，去掉末尾 /v1/realtime（examples/realtime 简单协议挂载路径）', () => {
    expect(deriveDefaultsBaseUrl('wss://gw.example.com/v1/realtime')).toBe('https://gw.example.com');
  });

  it('ws → http，去掉末尾 /ws（本地默认端点），端口保留', () => {
    expect(deriveDefaultsBaseUrl('ws://localhost:9000/ws')).toBe('http://localhost:9000');
  });

  it('expose 前缀属于基址：只剥 WS 挂载段，query/hash 丢弃', () => {
    expect(deriveDefaultsBaseUrl('wss://gw.example.com/expose/850187/v1/realtime?mode=video')).toBe(
      'https://gw.example.com/expose/850187',
    );
  });

  it('非已知 WS 挂载路径原样保留（fc_duplex 等端点由 404 落到"无 defaults 面"分支）', () => {
    expect(deriveDefaultsBaseUrl('ws://host:1234/custom/path')).toBe('http://host:1234/custom/path');
  });

  it('非法 URL 抛错（fetchNativeRecipe 捕获后回 ok:false 指路）', () => {
    expect(() => deriveDefaultsBaseUrl('not-a-url')).toThrow();
  });
});

describe('parseAgentToolsDefaults', () => {
  it('标准形状：壳段 = 最后一个 text 段之前的 text 段，ref = audio 段 file_path', () => {
    const recipe = parseAgentToolsDefaults({
      default_system: {
        segments: [
          { kind: 'text', text: '面壁小钢炮壳\n' },
          { kind: 'audio', audio: { source: 'path', file_path: '/data/ref_minicpm_signature.wav' } },
          { kind: 'text', text: '默认任务提示词' },
        ],
      },
      default_tts_prompt_audio: { source: 'path', file_path: '/data/ref_minicpm_signature.wav' },
      checkpoint_profile_id: 'pureagentv2_sdk005',
    });
    expect(recipe).toEqual({
      shellSegments: ['面壁小钢炮壳\n'],
      systemRefAudioPath: '/data/ref_minicpm_signature.wav',
      ttsPromptAudioPath: '/data/ref_minicpm_signature.wav',
      checkpointProfileId: 'pureagentv2_sdk005',
      taskPrompt: '默认任务提示词',
      toolNames: [],
      delegationDistribution: 'unknown',
      delegationHint: expect.stringContaining('无法推断') as unknown as string,
    });
  });

  it('防御形状：segment 用 type、音频路径平铺、tts 直接给字符串、profile 为数字', () => {
    const recipe = parseAgentToolsDefaults({
      default_system: {
        segments: [
          { type: 'text', text: 'shell-1\n' },
          { type: 'text', text: 'shell-2\n' },
          { type: 'audio', file_path: '/ref.wav' },
          { type: 'text', text: 'task' },
        ],
      },
      default_tts_prompt_audio: '/tts.wav',
      checkpoint_profile_id: 850187,
    });
    expect(recipe?.shellSegments).toEqual(['shell-1\n', 'shell-2\n']);
    expect(recipe?.systemRefAudioPath).toBe('/ref.wav');
    expect(recipe?.ttsPromptAudioPath).toBe('/tts.wav');
    expect(recipe?.checkpointProfileId).toBe('850187');
  });

  it('task_only 布局（仅一个 text 段）：壳段为空、该段落到 taskPrompt', () => {
    const recipe = parseAgentToolsDefaults({
      default_system: { segments: [{ kind: 'text', text: 'task only' }] },
      checkpoint_profile_id: 'task_only_line',
    });
    expect(recipe?.shellSegments).toEqual([]);
    expect(recipe?.taskPrompt).toBe('task only');
    expect(recipe?.systemRefAudioPath).toBe('');
  });

  it('形状不认识（非对象 / 无任何已知字段）回 undefined', () => {
    expect(parseAgentToolsDefaults(null)).toBeUndefined();
    expect(parseAgentToolsDefaults('nope')).toBeUndefined();
    expect(parseAgentToolsDefaults({ something_else: 1 })).toBeUndefined();
  });
});

describe('parseFcBoardDefaults', () => {
  it('顶层 checkpoint_profile_id + 原样 raw', () => {
    const json = { checkpoint_profile_id: 'sysalign_0807', units: { listen: 1 } };
    expect(parseFcBoardDefaults(json)).toEqual({ checkpointProfileId: 'sysalign_0807', raw: json });
  });

  it('profile 嵌套写法也认；缺失为空串', () => {
    expect(parseFcBoardDefaults({ profile: { checkpoint_profile_id: 'family004' } })?.checkpointProfileId).toBe(
      'family004',
    );
    expect(parseFcBoardDefaults({ units: {} })?.checkpointProfileId).toBe('');
    expect(parseFcBoardDefaults([])).toEqual({ checkpointProfileId: '', raw: [] });
    expect(parseFcBoardDefaults('nope')).toBeUndefined();
  });
});

/** 按 URL 后缀回应的注入 getter（顺带记录实际请求地址）。 */
function stubGetter(responses: Record<string, { status: number; body: string }>, calls: string[] = []): DefaultsGetter {
  return (url) => {
    calls.push(url);
    const matched = Object.entries(responses).find(([suffix]) => url.endsWith(suffix));
    if (!matched) return Promise.reject(new Error(`unexpected url: ${url}`));
    return Promise.resolve(matched[1]);
  };
}

describe('fetchNativeRecipe', () => {
  const agentToolsBody = JSON.stringify({
    default_system: {
      segments: [
        { kind: 'text', text: 'shell\n' },
        { kind: 'audio', audio: { source: 'path', file_path: '/ref.wav' } },
        { kind: 'text', text: 'task' },
      ],
    },
    default_tts_prompt_audio: { source: 'path', file_path: '/tts.wav' },
    checkpoint_profile_id: 'pureagentv2_sdk005',
  });
  const fcBoardBody = JSON.stringify({ checkpoint_profile_id: 'pureagentv2_sdk005', unit_budget: 4 });

  it('双端点通：ok=true，recipe + fcBoard 齐全，请求打到推导出的基址', async () => {
    const calls: string[] = [];
    const result = await fetchNativeRecipe({
      backendWsUrl: 'wss://gw.example.com/expose/850187/v1/realtime',
      getter: stubGetter(
        {
          [AGENT_TOOLS_DEFAULTS_PATH]: { status: 200, body: agentToolsBody },
          [FC_BOARD_DEFAULTS_PATH]: { status: 200, body: fcBoardBody },
        },
        calls,
      ),
    });
    expect(result.ok).toBe(true);
    expect(result.baseUrl).toBe('https://gw.example.com/expose/850187');
    expect(calls).toContain(`https://gw.example.com/expose/850187${AGENT_TOOLS_DEFAULTS_PATH}`);
    expect(calls).toContain(`https://gw.example.com/expose/850187${FC_BOARD_DEFAULTS_PATH}`);
    expect(result.recipe?.shellSegments).toEqual(['shell\n']);
    expect(result.recipe?.systemRefAudioPath).toBe('/ref.wav');
    expect(result.fcBoard?.checkpointProfileId).toBe('pureagentv2_sdk005');
    expect(result.detail).toContain('pureagentv2_sdk005');
  });

  it('agent_tools_v2 404 但 fc_board 有 profile：ok=true 无 recipe，detail 指明仅供人工核对', async () => {
    const result = await fetchNativeRecipe({
      backendWsUrl: 'ws://localhost:9000/ws',
      getter: stubGetter({
        [AGENT_TOOLS_DEFAULTS_PATH]: { status: 404, body: 'not found' },
        [FC_BOARD_DEFAULTS_PATH]: { status: 200, body: fcBoardBody },
      }),
    });
    expect(result.ok).toBe(true);
    expect(result.recipe).toBeUndefined();
    expect(result.fcBoard?.checkpointProfileId).toBe('pureagentv2_sdk005');
    expect(result.detail).toContain('HTTP 404');
    expect(result.detail).toContain('人工核对');
  });

  it('两个面都拉不到且有网络错误（404 + ECONNREFUSED）：ok=false，detail 先指向「连不上部署」', async () => {
    const result = await fetchNativeRecipe({
      backendWsUrl: 'wss://old-job.example.com/v1/realtime',
      getter: (url) =>
        url.endsWith(AGENT_TOOLS_DEFAULTS_PATH)
          ? Promise.resolve({ status: 404, body: '' })
          : Promise.reject(new Error('ECONNREFUSED')),
    });
    expect(result.ok).toBe(false);
    expect(result.recipe).toBeUndefined();
    expect(result.fcBoard).toBeUndefined();
    expect(result.detail).toContain('连不上该部署');
    expect(result.detail).toContain('测试连接');
    expect(result.detail).toContain('HTTP 404');
    expect(result.detail).toContain('ECONNREFUSED');
  });

  it('两个面都 404：detail 指路「无 defaults 自报面」+ 手填配方 / 沿用首页模板', async () => {
    const result = await fetchNativeRecipe({
      backendWsUrl: 'wss://gateway.example.com/job/1/expose/v1/realtime',
      getter: () => Promise.resolve({ status: 404, body: '' }),
    });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('无 defaults 自报面');
    expect(result.detail).toContain('agent_tools_v2：HTTP 404；fc_board：HTTP 404');
    expect(result.detail).toContain('完整配置模板');
  });

  it('AggregateError（message 为空、原因在 errors[].code）不再拼出空原因', async () => {
    const refused = Object.assign(new Error(''), { code: 'ECONNREFUSED', address: '10.0.0.1', port: 443 });
    const timedOut = Object.assign(new Error(''), { code: 'ETIMEDOUT', address: '::1', port: 443 });
    const result = await fetchNativeRecipe({
      backendWsUrl: 'wss://gateway.example.com/job/1/expose/v1/realtime',
      getter: () => Promise.reject(new AggregateError([refused, timedOut], '')),
    });
    expect(result.ok).toBe(false);
    expect(result.detail).not.toContain('：；');
    expect(result.detail).not.toMatch(/fc_board：）/);
    expect(result.detail).toContain('ECONNREFUSED 10.0.0.1:443');
    expect(result.detail).toContain('ETIMEDOUT ::1:443');
    expect(result.detail).toContain('连不上该部署');
  });

  it('200 但响应非 JSON / 形状不认识按失败计入 detail', async () => {
    const result = await fetchNativeRecipe({
      backendWsUrl: 'ws://localhost:9000/ws',
      getter: stubGetter({
        [AGENT_TOOLS_DEFAULTS_PATH]: { status: 200, body: '<html>登录页</html>' },
        [FC_BOARD_DEFAULTS_PATH]: { status: 200, body: '"字符串不是对象"' },
      }),
    });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('响应不是 JSON');
    expect(result.detail).toContain('响应形状不认识');
  });

  it('backendWsUrl 未配置 / 非法：不发请求，ok=false 指路先配好端点', async () => {
    const getter = () => Promise.reject(new Error('should not be called'));
    const empty = await fetchNativeRecipe({ backendWsUrl: '', getter });
    expect(empty.ok).toBe(false);
    expect(empty.baseUrl).toBe('');
    expect(empty.detail).toContain('未配置模型端点');
    const invalid = await fetchNativeRecipe({ backendWsUrl: 'not a url', getter });
    expect(invalid.ok).toBe(false);
    expect(invalid.detail).toContain('不是合法 URL');
  });
});

describe('工具面 → 委派分布推断', () => {
  it('含 delegation_control → control_send；仅 delegate_task → delegate_only；无委派工具 → no_delegation；空 → unknown', async () => {
    const { inferDelegationDistribution, parseAgentToolsDefaults } = await import('../src/plugins/o5-adapter/native-recipe');
    expect(inferDelegationDistribution(['delegate_task', 'delegation_control', 'show_card']).distribution).toBe('control_send');
    expect(inferDelegationDistribution(['delegate_task', 'show_card']).distribution).toBe('delegate_only');
    expect(inferDelegationDistribution(['amap_weather', 'show_card']).distribution).toBe('no_delegation');
    expect(inferDelegationDistribution([]).distribution).toBe('unknown');
    const recipe = parseAgentToolsDefaults({
      default_system: {
        segments: [{ kind: 'text', text: '壳\n' }, { kind: 'text', text: '任务' }],
        tools: [{ type: 'function', function: { name: 'delegate_task' } }, { name: 'show_card' }],
      },
    });
    expect(recipe?.toolNames).toEqual(['delegate_task', 'show_card']);
    expect(recipe?.delegationDistribution).toBe('delegate_only');
    expect(recipe?.delegationHint).toContain('固定使用 message 单工具投信');
    const control = inferDelegationDistribution(['delegate_task', 'delegation_control']);
    expect(control.hint).toContain('不兼容');
    expect(control.hint).not.toContain('建议打开');
  });
});
