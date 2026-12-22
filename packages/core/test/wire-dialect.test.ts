/**
 * wire 方言编解码单测（semantic-v3 / realtime-plain ↔ 内部 semantic v3 事件模型）。
 *
 * wire 形状依据：MiniCPM-o-Demo worker.py（_init_payload / _input_payload）、
 * py_backend/fc_duplex_runtime.py（下行摊平帧）与 examples/realtime 探针协议。
 */
import { describe, expect, it } from 'vitest';
import type { SessionInitEvent } from '@cpmo/protocol';
import { SemanticV3Codec, SemanticV4Codec, WIRE_DIALECTS, createWireCodec } from '../src/plugins/o5-adapter/wire-dialect';
import { GptLiveCodec } from '../src/plugins/o5-adapter/wire-dialect-gpt-live';

const liveTool = {
  type: 'function' as const,
  function: {
    name: 'live_echo',
    description: '当前会话动态回显',
    parameters: { type: 'object', properties: { message: { type: 'string' } } },
  },
};

describe('createWireCodec / SemanticV3Codec', () => {
  it('v4 translates PCM, standalone receipts and atomic tool content without changing v3', () => {
    const codec = createWireCodec('semantic-v4');
    codec.encode({ type: 'session.init', protocol_version: '4', mode: 'full_duplex', fc_duplex: true,
      generate_audio: false, system: { segments: [], tools: [] } });
    expect(codec.encode({ type: 'input.append', input_id: 'unit_001', input: { input_id: 'unit_001', audio: 'AAAAAA==' } }))
      .toEqual({ type: 'input.append', input: { input_id: 'unit_001', audio_base64: 'AAAAAA==', sample_rate: 16000 } });
    expect(codec.encode({ type: 'input.standalone', text: '历史', origin: 'notice', event_id: 'memory_1' }))
      .toEqual({ type: 'input.standalone_event', content: '历史', event_id: 'memory_1' });
    expect(codec.encode({ type: 'input.tool_result', tool_call_id: 'tc_1', result: '结果' }))
      .toEqual({ type: 'input.tool_result', tool_call_id: 'tc_1', content: '结果' });
    expect(codec.decode({ type: 'response.unit.started', input_id: 'unit_001', unit_index: 0,
      tool_events: [], standalone_events: [{ event_id: 'memory_1' }] }).events[0])
      .toMatchObject({ standalone_events: [{ event_id: 'memory_1' }] });
  });
  it('工厂按方言返回 codec；方言 = MiniCPM-o 5.5 v3/v4/v5 + realtime-plain + GPT-Live + MOSS Live + 第三方前台 provider', () => {
    expect(WIRE_DIALECTS).toEqual([
      'semantic-v3', 'semantic-v4', 'semantic-v5', 'realtime-plain', 'gpt-live', 'moss-live',
      'gemini-live', 'qwen-omni-realtime',
    ]);
    expect(createWireCodec('semantic-v3')).toBeInstanceOf(SemanticV3Codec);
    expect(createWireCodec('semantic-v3')).not.toBeInstanceOf(SemanticV4Codec);
    expect(createWireCodec('semantic-v4')).toBeInstanceOf(SemanticV4Codec);
    expect(createWireCodec('realtime-plain')).toBeInstanceOf(RealtimePlainCodec);
    expect(createWireCodec('gpt-live')).toBeInstanceOf(GptLiveCodec);
  });

  it('input.interrupt 是内部事件：MiniCPM-o 5.5 两种方言都不上 wire（打断走下一拍 force_listen）', () => {
    expect(new SemanticV3Codec().encode({ type: 'input.interrupt' })).toBeNull();
    expect(new RealtimePlainCodec().encode({ type: 'input.interrupt' })).toBeNull();
  });

  const v3 = new SemanticV3Codec();

  it('session.init：v3 字段全部嵌进 payload 信封（worker._init_payload 只读 payload）', () => {
    const init: SessionInitEvent = {
      type: 'session.init',
      protocol_version: '3',
      mode: 'full_duplex',
      fc_duplex: true,
      generate_audio: false,
      system: {
        segments: [
          { kind: 'text', text: '你是一个语音助手。' },
          { kind: 'audio', audio: { source: 'path', file_path: '/ref.wav' } },
        ],
        tools: [{ type: 'function', function: { name: 'lookup', strict: true, parameters: { type: 'object' } } }],
      },
    };
    // 帧形状快照：docs/fc-duplex/semantic-realtime-api-v3.md 顶部示例同形
    expect(v3.encode(init)).toEqual({
      type: 'session.init',
      payload: {
        protocol_version: '3',
        mode: 'full_duplex',
        fc_duplex: true,
        generate_audio: false,
        system: {
          segments: [
            { kind: 'text', text: '你是一个语音助手。' },
            { kind: 'audio', audio: { source: 'path', file_path: '/ref.wav' } },
          ],
          tools: [{ type: 'function', function: { name: 'lookup', strict: true, parameters: { type: 'object' } } }],
        },
      },
    });
  });

  it('session.init：tts_prompt_audio/config/unit_policy 显式配置时进 payload', () => {
    const wire = v3.encode({
      type: 'session.init',
      protocol_version: '3',
      mode: 'full_duplex',
      fc_duplex: true,
      generate_audio: true,
      system: { segments: [], tools: [] },
      tts_prompt_audio: { source: 'path', file_path: '/tts.wav' },
      config: { length_penalty: 1.1 },
      unit_policy: { non_spoken_budgets_while_listening: [45] },
    } as SessionInitEvent) as { payload: Record<string, unknown> };
    expect(wire.payload.tts_prompt_audio).toEqual({ source: 'path', file_path: '/tts.wav' });
    expect(wire.payload.config).toEqual({ length_penalty: 1.1 });
    expect(wire.payload.unit_policy).toEqual({ non_spoken_budgets_while_listening: [45] });
    expect(wire.payload).not.toHaveProperty('type');
  });

  it('input.append：只发 input 容器，顶层 input_id（本地 ACK 字段）不上 wire', () => {
    expect(
      v3.encode({
        type: 'input.append',
        input_id: 'unit_001',
        input: { audio: 'QUJD', input_id: 'unit_001', force_listen: true },
      }),
    ).toEqual({
      type: 'input.append',
      input: { audio: 'QUJD', input_id: 'unit_001', force_listen: true },
    });
  });

  it('tool_result 家族：result → content 文本项数组；delta 为纯字符串', () => {
    expect(v3.encode({ type: 'input.tool_result', tool_call_id: 'tc_1', result: '晴，25°C' })).toEqual({
      type: 'input.tool_result',
      tool_call_id: 'tc_1',
      content: [{ kind: 'text', text: '晴，25°C' }],
    });
    expect(v3.encode({ type: 'input.tool_result.delta', tool_call_id: 'tc_1', delta: '第一段' })).toEqual({
      type: 'input.tool_result.delta',
      tool_call_id: 'tc_1',
      delta: '第一段',
    });
    expect(v3.encode({ type: 'input.tool_result.done', tool_call_id: 'tc_1' })).toEqual({
      type: 'input.tool_result.done',
      tool_call_id: 'tc_1',
    });
  });

  it('input.standalone：真机 worker 不支持该帧型，不发送', () => {
    expect(v3.encode({ type: 'input.standalone', text: '提醒' })).toBeNull();
  });

  it('input.tool_definition：会话内工具更新扩展原样送入 semantic-v3 worker', () => {
    expect(v3.encode({ type: 'input.tool_definition', action: 'upsert', tool: liveTool })).toEqual({
      type: 'input.tool_definition',
      action: 'upsert',
      tool: liveTool,
    });
    expect(v3.encode({ type: 'input.tool_definition', action: 'remove', tool: liveTool })).toEqual({
      type: 'input.tool_definition',
      action: 'remove',
      tool: liveTool,
    });
  });

  it('decode：session.created/closed 走生命周期通道，response.* 原样透传', () => {
    const created = v3.decode({ type: 'session.created', session_id: 'sess_1' });
    expect(created.events).toHaveLength(0);
    expect(created.lifecycle).toMatchObject({ type: 'session.created', sessionId: 'sess_1' });
    const closed = v3.decode({
      type: 'session.closed',
      reason: 'backend_error',
      diagnostic: { message: 'protocol_version missing' },
    });
    expect(closed.lifecycle).toMatchObject({
      type: 'session.closed',
      reason: 'backend_error',
      message: 'protocol_version missing',
    });
    const committed = { type: 'response.unit.committed', input_id: 'unit_001' };
    expect(v3.decode(committed).events).toEqual([committed]);
  });

  it('decode：网关顶层 error 帧 → 生命周期 closed（reason=error.code，message=error.message），不再原样透传', () => {
    // 10-02 一次真实部署实抓（Gateway 1.0.0-alpha.2）：error 帧之后网关关连接（1000 / 1013）
    const cases: Array<[string, string]> = [
      ['session_failed', 'server rejected WebSocket connection: HTTP 403'],
      ['worker_busy', 'no idle worker'],
      ['queue_full', 'queue is full'],
    ];
    for (const [code, message] of cases) {
      const frame = { type: 'error', error: { code, message, type: 'server_error' } };
      expect(v3.decode(frame)).toEqual({ events: [], lifecycle: { type: 'session.closed', reason: code, message, raw: frame } });
    }
    // 旧形状：error 是字符串 / 顶层 message；什么都取不出就带整帧原文（绝不吞）
    expect(v3.decode({ type: 'error', error: 'boom' }).lifecycle).toMatchObject({ reason: 'backend_error', message: 'boom' });
    expect(v3.decode({ type: 'error', message: 'bad payload' }).lifecycle).toMatchObject({ reason: 'backend_error', message: 'bad payload' });
    expect(v3.decode({ type: 'error', error: { code: 'x' } }).lifecycle).toMatchObject({
      reason: 'x',
      message: '{"type":"error","error":{"code":"x"}}',
    });
  });

  it('decode：网关排队帧 queued/queue_update/queue_done → 生命周期 session.queue（位置 / 队列长度 / 预计等待 / 编号）', () => {
    // 帧形状依据 MiniCPM-o-Demo@cjp/o5-fc-dev gateway.py `_api_worker_passthrough_ws`（send_json 三处）：
    // queued 带 position / estimated_wait_s / ticket_id / queue_length，queue_update 不带 ticket_id，queue_done 无字段
    const frame = { type: 'session.queued', position: 2, estimated_wait_s: 18.6, ticket_id: 'q_befaa6ff4f44', queue_length: 3 };
    const queued = v3.decode(frame);
    expect(queued.events).toHaveLength(0);
    expect(queued.lifecycle).toEqual({
      type: 'session.queue',
      phase: 'queued',
      position: 2,
      estimatedWaitSeconds: 18.6,
      queueLength: 3,
      ticketId: 'q_befaa6ff4f44',
      raw: frame,
    });
    const update = v3.decode({ type: 'session.queue_update', position: 1, estimated_wait_s: 5, queue_length: 2 });
    expect(update.lifecycle).toMatchObject({ type: 'session.queue', phase: 'update', position: 1, estimatedWaitSeconds: 5, queueLength: 2 });
    expect(update.lifecycle).not.toHaveProperty('ticketId');
    const done = v3.decode({ type: 'session.queue_done' });
    expect(done.events).toHaveLength(0);
    expect(done.lifecycle).toEqual({ type: 'session.queue', phase: 'done', raw: { type: 'session.queue_done' } });
  });

  it('decode：排队帧字段形状不对就当没给（不猜、不伪造 0），两种方言同口径', () => {
    for (const codec of [v3, new RealtimePlainCodec()]) {
      const lifecycle = codec.decode({
        type: 'session.queue_update',
        position: 1.5,
        estimated_wait_s: Number.NaN,
        queue_length: '3',
        ticket_id: '  ',
      }).lifecycle;
      expect(lifecycle).toMatchObject({ type: 'session.queue', phase: 'update' });
      for (const key of ['position', 'estimatedWaitSeconds', 'queueLength', 'ticketId']) expect(lifecycle).not.toHaveProperty(key);
      expect(codec.decode({ type: 'session.queued', position: -1, estimated_wait_s: -2, queue_length: null }).lifecycle).toEqual({
        type: 'session.queue',
        phase: 'queued',
        raw: { type: 'session.queued', position: -1, estimated_wait_s: -2, queue_length: null },
      });
      // 0 是合法值：位置 0 = 已分配，预计 0 = 网关估不出（是否显示由界面决定）
      expect(codec.decode({ type: 'session.queue_update', position: 0, estimated_wait_s: 0, queue_length: 0 }).lifecycle).toMatchObject({
        position: 0,
        estimatedWaitSeconds: 0,
        queueLength: 0,
      });
    }
  });

  it('decode：response.unit.started → 内部 unit.started（tool_events 归属台账）', () => {
    // fc_duplex_runtime.py `_emit_unit_input_events()`：tool_events 项 {type, tool_call_id}
    const result = v3.decode({
      type: 'response.unit.started',
      input_id: 'unit_003',
      unit_index: 3,
      tool_events: [{ type: 'tool_result', tool_call_id: 'tc_000001' }],
    });
    expect(result.events).toEqual([
      {
        type: 'response.unit.started',
        input_id: 'unit_003',
        unit_index: 3,
        tool_events: [{ type: 'tool_result', tool_call_id: 'tc_000001' }],
      },
    ]);
    // input_id 可为 null（真机 Optional[str]）
    const noId = v3.decode({ type: 'response.unit.started', input_id: null, unit_index: 0, tool_events: [] });
    expect(noId.events).toEqual([
      { type: 'response.unit.started', input_id: null, unit_index: 0, tool_events: [] },
    ]);
  });

  it('decode：response.non_spoken.end → 内部 non_spoken.end（lane 终止）', () => {
    // fc_duplex_runtime.py `_emit_non_spoken_end()`：reason ∈ eos|no_action|budget_reached
    expect(v3.decode({ type: 'response.non_spoken.end', unit_index: 5, reason: 'no_action' }).events).toEqual([
      { type: 'response.non_spoken.end', unit_index: 5, reason: 'no_action' },
    ]);
  });

  it('decode：真机 tool_call 新形状（begin 无 name 不译 / delta steps 批 / done 取 call）', () => {
    // `_begin_block('tool_call')`：begin 只带 tool_call_id + unit_index，无工具名——不译
    expect(v3.decode({ type: 'response.tool_call.begin', tool_call_id: 'tc_000001', unit_index: 4 }).events).toHaveLength(0);
    // `_flush_generation_batch()`：delta 走 steps 批（pending 项跳过、text 项拼接）
    expect(
      v3.decode({
        type: 'response.tool_call.delta',
        tool_call_id: 'tc_000001',
        unit_index: 4,
        steps: [{ kind: 'pending' }, { kind: 'text', text: '{"requ' }, { kind: 'text', text: 'est"' }],
      }).events,
    ).toEqual([{ type: 'response.tool_call.delta', tool_call_id: 'tc_000001', args_delta: '{"request"' }]);
    // 纯 pending 批：无增量文本，不产事件
    expect(
      v3.decode({ type: 'response.tool_call.delta', tool_call_id: 'tc_000001', unit_index: 4, steps: [{ kind: 'pending' }] })
        .events,
    ).toHaveLength(0);
    // `_emit_close_for_span()`：done 成功帧 call.arguments 可能已 json.loads 为对象 → 序列化回 args_raw
    expect(
      v3.decode({
        type: 'response.tool_call.done',
        tool_call_id: 'tc_000001',
        unit_index: 4,
        full_text: '<|tool_call|>…',
        call: { name: 'delegate_task', arguments: { request: '查天气' } },
      }).events,
    ).toEqual([
      { type: 'response.tool_call.done', tool_call_id: 'tc_000001', name: 'delegate_task', args_raw: '{"request":"查天气"}' },
    ]);
    // arguments 保持字符串时原样透传
    expect(
      v3.decode({
        type: 'response.tool_call.done',
        tool_call_id: 'tc_000002',
        unit_index: 4,
        full_text: 'x',
        call: { name: 'show_card', arguments: '{"a":1}' },
      }).events,
    ).toEqual([{ type: 'response.tool_call.done', tool_call_id: 'tc_000002', name: 'show_card', args_raw: '{"a":1}' }]);
    // 错误帧（aborted / incomplete_bpe_at_stream_end）无 call → 不产生内部 done，改译「被放弃」
    expect(
      v3.decode({ type: 'response.tool_call.done', tool_call_id: 'tc_000003', unit_index: 4, error: 'aborted' }).events,
    ).toEqual([
      { type: 'response.tool_call.aborted', tool_call_id: 'tc_000003', stage: 'args', reason: 'aborted', source: 'done_error', unit_index: 4 },
    ]);
  });

  it('decode：两种 abort 形态归一为 response.tool_call.aborted（stage 按是否已检出完整调用判定）', () => {
    const codec = new SemanticV3Codec();
    // 形态一：真机 done 错误帧（参数流没闭合），工具名从已收到的参数流尽力解析
    codec.decode({
      type: 'response.tool_call.delta',
      tool_call_id: 'tc_000010',
      unit_index: 7,
      steps: [{ kind: 'text', text: '<function name="show_card"><param name="card">{"type": "list",' }],
    });
    expect(codec.decode({ type: 'response.tool_call.done', tool_call_id: 'tc_000010', unit_index: 8, error: 'aborted' }).events).toEqual([
      {
        type: 'response.tool_call.aborted',
        tool_call_id: 'tc_000010',
        stage: 'args',
        reason: 'aborted',
        source: 'done_error',
        name: 'show_card',
        unit_index: 8,
      },
    ]);
    // 解析失败的错误帧同样不可执行：reason 保留原文
    expect(
      codec.decode({ type: 'response.tool_call.done', tool_call_id: 'tc_000011', error: 'incomplete_bpe_at_stream_end' }).events,
    ).toEqual([
      { type: 'response.tool_call.aborted', tool_call_id: 'tc_000011', stage: 'args', reason: 'incomplete_bpe_at_stream_end', source: 'done_error' },
    ]);
    // 形态二：协议 §4.4 response.tool_call.abort——参数闭合前到达 = args
    expect(codec.decode({ type: 'response.tool_call.abort', tool_call_id: 'tc_000012' }).events).toEqual([
      { type: 'response.tool_call.aborted', tool_call_id: 'tc_000012', stage: 'args', reason: 'aborted', source: 'abort' },
    ]);
    // 已译出完整 done 之后再来 abort = 执行中的取消请求（stage=executing，工具名取 done 的）
    codec.decode({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_000013',
      call: { name: 'delegate_task', arguments: { message: '查天气' } },
    });
    expect(codec.decode({ type: 'response.tool_call.abort', tool_call_id: 'tc_000013', unit_index: 9 }).events).toEqual([
      {
        type: 'response.tool_call.aborted',
        tool_call_id: 'tc_000013',
        stage: 'executing',
        reason: 'aborted',
        source: 'abort',
        name: 'delegate_task',
        unit_index: 9,
      },
    ]);
  });

  it('decode：think begin/delta/end → 内部 think 事件（delta 兼容 steps 批，空批不产事件）', () => {
    expect(v3.decode({ type: 'response.think.begin', unit_index: 3 }).events).toEqual([{ type: 'response.think.begin', unit_index: 3 }]);
    expect(v3.decode({ type: 'response.think.delta', delta: '我需要先判断' }).events).toEqual([
      { type: 'response.think.delta', delta: '我需要先判断' },
    ]);
    expect(
      v3.decode({ type: 'response.think.delta', unit_index: 3, steps: [{ kind: 'pending' }, { kind: 'text', text: '用户要' }] }).events,
    ).toEqual([{ type: 'response.think.delta', delta: '用户要', unit_index: 3 }]);
    expect(v3.decode({ type: 'response.think.delta', steps: [{ kind: 'pending' }] }).events).toHaveLength(0);
    expect(v3.decode({ type: 'response.think.end' }).events).toEqual([{ type: 'response.think.end' }]);
  });

  it('decode：spoken.delta 新形状（steps 批文本 / audio 帧）归一化为内部 {text, audio?}', () => {
    expect(
      v3.decode({
        type: 'response.spoken.delta',
        unit_index: 2,
        steps: [{ kind: 'pending' }, { kind: 'text', text: '你好' }],
      }).events,
    ).toEqual([{ type: 'response.spoken.delta', text: '你好', unit_index: 2 }]);
    expect(
      v3.decode({ type: 'response.spoken.delta', unit_index: 2, audio: 'QUJD', sample_rate: 24000 }).events,
    ).toEqual([{ type: 'response.spoken.delta', text: '', audio: 'QUJD', unit_index: 2 }]);
    // 纯 pending 空批：无事件
    expect(v3.decode({ type: 'response.spoken.delta', unit_index: 2, steps: [{ kind: 'pending' }] }).events).toHaveLength(0);
    // 旧形状（顶层 text）透传
    const legacy = { type: 'response.spoken.delta', text: '旧形状' };
    expect(v3.decode(legacy).events).toEqual([legacy]);
  });
});

// 会话级关工具调用（session.start.fc=false → init fc_duplex=false）：同一网关部署改发 realtime-plain 形状。
// 帧形状照 10-02 一次真实部署实抓（Gateway 1.0.0-alpha.2，内部有抓包记录）：每拍一条 output.delta，listen 不带 response_id；开口后 text 与 audio 分帧（同 input_id /
// response_id），audio 是 24k f32le base64；回到倾听的那拍 listen 带着刚说完的 response_id。
describe('SemanticV3Codec：fc_duplex=false 普通双工下行（realtime-plain 形状）', () => {
  const SESSION = 'sess_a3046cf883ba';
  const RESPONSE = 'resp_d17a7ad4b6f8';
  const metrics = (nTokens: number) => ({ backend: 'pytorch', kv_cache_length: 393, generate_ms: 17.8, n_tokens: nTokens, wall_clock_ms: 277.4 });
  /** 一拍 24k f32le（截短到 8 个采样，形状同真机）。 */
  const AUDIO = Buffer.from(new Float32Array([0, 0.1, -0.1, 0.2, -0.2, 0.05, 0, 0]).buffer).toString('base64');
  const delta = (kind: 'listen' | 'text' | 'audio', inputId: string, extra: Record<string, unknown> = {}) => ({
    type: 'response.output.delta',
    kind,
    session_id: SESSION,
    input_id: inputId,
    metrics: metrics(kind === 'listen' ? 0 : 3),
    server_send_ts: 1790954499.73,
    ...extra,
  });

  it('listen → text/audio 分帧 → 带 response_id 的 listen：译出口播增量（文字、音频）与一条 turn_eos', () => {
    const v3 = new SemanticV3Codec();
    const events = [
      delta('listen', 'unit_001'),
      delta('listen', 'unit_002'),
      delta('text', 'unit_007', { response_id: RESPONSE, text: '嗨，我是' }),
      delta('audio', 'unit_007', { response_id: RESPONSE, audio: AUDIO }),
      delta('text', 'unit_008', { response_id: RESPONSE, text: 'AI助手，可以' }),
      delta('audio', 'unit_008', { response_id: RESPONSE, audio: AUDIO }),
      delta('audio', 'unit_009', { response_id: RESPONSE, audio: AUDIO }), // 尾拍只有音频
      delta('listen', 'unit_009', { response_id: RESPONSE }), // 说完回到倾听
      delta('listen', 'unit_010'),
    ].flatMap((frame) => {
      const result = v3.decode(frame);
      expect(result.lifecycle).toBeUndefined();
      expect(result.events.at(-1)).toEqual({ type: 'response.context.usage', metrics: frame.metrics, input_id: frame.input_id, boundary: frame.kind === 'listen' });
      return result.events.filter((event) => event.type !== 'response.context.usage');
    });
    expect(events).toEqual([
      { type: 'response.spoken.delta', text: '嗨，我是' },
      { type: 'response.spoken.delta', text: '', audio: AUDIO },
      { type: 'response.spoken.delta', text: 'AI助手，可以' },
      { type: 'response.spoken.delta', text: '', audio: AUDIO },
      { type: 'response.spoken.delta', text: '', audio: AUDIO },
      { type: 'response.spoken.end', reason: 'turn_eos' },
    ]);
  });

  it('response.done 与 listen 双收尾去重；每个 codec 实例（= 每条连接）各自记 speaking', () => {
    const v3 = new SemanticV3Codec();
    v3.decode(delta('text', 'unit_003', { response_id: RESPONSE, text: '好的' }));
    expect(v3.decode({ type: 'response.done', session_id: SESSION, response_id: RESPONSE, text: '好的' }).events).toEqual([
      { type: 'response.spoken.end', reason: 'turn_eos' },
      { type: 'response.context.usage', metrics: {}, boundary: true },
    ]);
    expect(v3.decode(delta('listen', 'unit_004', { response_id: RESPONSE })).events).toEqual([
      { type: 'response.context.usage', metrics: metrics(0), input_id: 'unit_004', boundary: true },
    ]); // 已收尾
    expect(v3.decode({ type: 'response.done', session_id: SESSION }).events).toEqual([
      { type: 'response.context.usage', metrics: {}, boundary: true },
    ]); // 没开口不产生 spoken.end
    // 另一条连接的 codec：没有残留的 speaking 状态
    const next = new SemanticV3Codec();
    expect(next.decode(delta('listen', 'unit_001', { response_id: RESPONSE })).events).toEqual([
      { type: 'response.context.usage', metrics: metrics(0), input_id: 'unit_001', boundary: true },
    ]);
  });

  it('同一 codec 照常解 FC 形状：unit 四件套不受影响（encode 也不变）', () => {
    const v3 = new SemanticV3Codec();
    expect(
      v3.decode({ type: 'response.spoken.delta', unit_index: 3, steps: [{ kind: 'text', text: '你好' }] }).events,
    ).toEqual([{ type: 'response.spoken.delta', text: '你好', unit_index: 3 }]);
    expect(v3.decode({ type: 'response.spoken.end', unit_index: 3, reason: 'listen' }).events).toEqual([
      { type: 'response.spoken.end', unit_index: 3, reason: 'listen' },
    ]);
    // fc=false 的 init 仍是 v3 信封（fc_duplex=false、tools=[]），部署接受
    const wire = v3.encode({
      type: 'session.init',
      protocol_version: '3',
      mode: 'full_duplex',
      fc_duplex: false,
      generate_audio: true,
      system: { segments: [{ kind: 'text', text: '壳段\n' }], tools: [] },
    }) as { type: string; payload: Record<string, unknown> };
    expect(wire).toMatchObject({ type: 'session.init', payload: { fc_duplex: false, system: { tools: [] } } });
  });
});

// ─────────────────────────────────────────────────────────────
// realtime-plain（MiniCPM-o-Demo examples/realtime 简单实时协议）
// wire 形状依据：examples/realtime/audio_probe.py / video_probe.py
//（2026-09-02 对该分支部署实测：v3 fc init 全程不开口，
//  此协议 init 后正常口播）。
// ─────────────────────────────────────────────────────────────
import { RealtimePlainCodec } from '../src/plugins/o5-adapter/wire-dialect';

describe('RealtimePlainCodec.encode', () => {
  const rp = new RealtimePlainCodec();

  it('session.init：payload 只带 system_prompt（文本段拼接；音频段/tools/tts 一律不上 wire）', () => {
    const init: SessionInitEvent = {
      type: 'session.init',
      protocol_version: '3',
      mode: 'full_duplex',
      fc_duplex: true,
      generate_audio: true,
      system: {
        segments: [
          { kind: 'text', text: '壳段\n' },
          { kind: 'audio', audio: { source: 'path', file_path: '/ref.wav' } },
          { kind: 'text', text: '任务提示词' },
        ],
        tools: [{ type: 'function', function: { name: 'delegate_task', parameters: { type: 'object' } } }],
      },
      tts_prompt_audio: { source: 'path', file_path: '/tts.wav' },
    };
    const wire = rp.encode(init) as { type: string; payload: Record<string, unknown> };
    expect(wire.type).toBe('session.init');
    expect(wire.payload).toEqual({ system_prompt: '壳段\n任务提示词' });
  });

  it('input.append：audio + force_listen 显式默认 false，无 input_id；video 帧带 max_slice_nums=1', () => {
    const audioOnly = rp.encode({
      type: 'input.append',
      input_id: 'unit_001',
      input: { audio: 'QUJD', input_id: 'unit_001' },
    }) as { type: string; input: Record<string, unknown> };
    expect(audioOnly.input).toEqual({ audio: 'QUJD', force_listen: false });

    const withVideo = rp.encode({
      type: 'input.append',
      input_id: 'unit_002',
      input: { audio: 'QUJD', input_id: 'unit_002', video_frames: ['SlBFRw=='] },
    }) as { type: string; input: Record<string, unknown> };
    expect(withVideo.input.video_frames).toEqual(['SlBFRw==']);
    expect(withVideo.input.max_slice_nums).toBe(1);
  });

  it('工具/独立文本通道不存在：tool_result 家族与 standalone 一律不发', () => {
    expect(rp.encode({ type: 'input.standalone', text: '你好' })).toBeNull();
    expect(rp.encode({ type: 'input.tool_definition', action: 'upsert', tool: liveTool })).toBeNull();
    expect(rp.encode({ type: 'input.tool_result', tool_call_id: 't1', result: 'ok' })).toBeNull();
    expect(rp.encode({ type: 'input.tool_result.delta', tool_call_id: 't1', delta: 'o' })).toBeNull();
    expect(rp.encode({ type: 'input.tool_result.done', tool_call_id: 't1' })).toBeNull();
  });
});

describe('RealtimePlainCodec.decode', () => {
  it('output.delta text/audio → 内部 spoken.delta；listen → spoken.end(turn_eos)', () => {
    const rp = new RealtimePlainCodec();
    expect(rp.decode({ type: 'response.output.delta', kind: 'text', text: '你好' }).events).toEqual([
      { type: 'response.spoken.delta', text: '你好' },
    ]);
    expect(rp.decode({ type: 'response.output.delta', kind: 'audio', audio: 'QUJD' }).events).toEqual([
      { type: 'response.spoken.delta', text: '', audio: 'QUJD' },
    ]);
    expect(rp.decode({ type: 'response.output.delta', kind: 'listen' }).events).toEqual([
      { type: 'response.spoken.end', reason: 'turn_eos' },
      { type: 'response.context.usage', metrics: {}, boundary: true },
    ]);
  });

  it('listen 与 response.done 双收尾去重：只译出一条 spoken.end', () => {
    const rp = new RealtimePlainCodec();
    rp.decode({ type: 'response.output.delta', kind: 'text', text: '好的' });
    expect(rp.decode({ type: 'response.output.delta', kind: 'listen' }).events).toHaveLength(2);
    expect(rp.decode({ type: 'response.done', text: '好的' }).events).toHaveLength(1); // 只有用量边界，不重复收尾
    // 未开口时的 listen/done 也不产生收尾事件
    expect(rp.decode({ type: 'response.output.delta', kind: 'listen' }).events).toHaveLength(1);
    expect(rp.decode({ type: 'response.done' }).events).toHaveLength(1);
    // 新一轮开口后 done 单独收尾
    rp.decode({ type: 'response.output.delta', kind: 'audio', audio: 'QUJD' });
    expect(rp.decode({ type: 'response.done' }).events).toEqual([
      { type: 'response.spoken.end', reason: 'turn_eos' },
      { type: 'response.context.usage', metrics: {}, boundary: true },
    ]);
  });

  it('生命周期：created/closed/排队帧走 lifecycle 通道，error → closed(backend_error) 带原文', () => {
    const rp = new RealtimePlainCodec();
    expect(rp.decode({ type: 'session.created', session_id: 's1' }).lifecycle).toMatchObject({
      type: 'session.created',
      sessionId: 's1',
    });
    expect(rp.decode({ type: 'session.queue_done' }).lifecycle).toMatchObject({ type: 'session.queue', phase: 'done' });
    expect(rp.decode({ type: 'session.queued', position: 2, estimated_wait_s: 9.5, ticket_id: 'q_1', queue_length: 4 }).lifecycle).toMatchObject({
      type: 'session.queue',
      phase: 'queued',
      position: 2,
      estimatedWaitSeconds: 9.5,
      queueLength: 4,
      ticketId: 'q_1',
    });
    const closed = rp.decode({ type: 'session.closed', reason: 'user_stop' }).lifecycle;
    expect(closed).toMatchObject({ type: 'session.closed', reason: 'user_stop' });
    const err = rp.decode({ type: 'error', message: 'bad payload' }).lifecycle;
    expect(err).toMatchObject({ type: 'session.closed', reason: 'backend_error' });
    expect((err as { message?: string }).message).toContain('bad payload');
    // 同一网关的结构化 error 帧：与 semantic-v3 同口径（reason=error.code）
    expect(
      rp.decode({ type: 'error', error: { code: 'worker_busy', message: 'no idle worker', type: 'server_error' } }).lifecycle,
    ).toMatchObject({ type: 'session.closed', reason: 'worker_busy', message: 'no idle worker' });
  });

  it('工厂按方言返回 realtime-plain codec', () => {
    expect(createWireCodec('realtime-plain').dialect).toBe('realtime-plain');
  });
});
