/**
 * semantic-v5 wire 编解码单测：下行帧（unit 四件套 / tool_call / think / spoken / 排队 / error）与 input.interrupt 等公共形状。
 */
import { describe, expect, it } from 'vitest';
import { SemanticV5Codec, WIRE_DIALECTS, createWireCodec } from '../src/plugins/o5-adapter/wire-dialect';
import { GptLiveCodec } from '../src/plugins/o5-adapter/wire-dialect-gpt-live';

const liveTool = {
  type: 'function' as const,
  function: {
    name: 'live_echo',
    description: '当前会话动态回显',
    parameters: { type: 'object', properties: { message: { type: 'string' } } },
  },
};

describe('createWireCodec / WIRE_DIALECTS', () => {
  it('方言词表只保留 semantic-v5 与第三方 provider；工厂按方言返回 codec', () => {
    expect(WIRE_DIALECTS).toEqual(['semantic-v5', 'gpt-live', 'moss-live', 'gemini-live', 'qwen-omni-realtime']);
    expect(createWireCodec('semantic-v5')).toBeInstanceOf(SemanticV5Codec);
    expect(createWireCodec('gpt-live')).toBeInstanceOf(GptLiveCodec);
  });

  it('input.interrupt 是内部事件：semantic-v5 不上 wire（打断走下一拍 force_listen）', () => {
    expect(new SemanticV5Codec().encode({ type: 'input.interrupt' })).toBeNull();
  });

  it('input.tool_definition：会话内工具更新扩展原样送入 semantic-v5 worker', () => {
    const codec = new SemanticV5Codec();
    expect(codec.encode({ type: 'input.tool_definition', action: 'upsert', tool: liveTool })).toEqual({
      type: 'input.tool_definition',
      action: 'upsert',
      tool: liveTool,
    });
    expect(codec.encode({ type: 'input.tool_definition', action: 'remove', tool: liveTool })).toEqual({
      type: 'input.tool_definition',
      action: 'remove',
      tool: liveTool,
    });
  });
});

describe('SemanticV5Codec.decode 公共事件', () => {
  const codec = () => new SemanticV5Codec();

  it('decode：session.created/closed 走生命周期通道，response.* 原样透传', () => {
    const c = codec();
    const created = c.decode({ type: 'session.created', session_id: 'sess_1' });
    expect(created.events).toHaveLength(0);
    expect(created.lifecycle).toMatchObject({ type: 'session.created', sessionId: 'sess_1' });
    const closed = c.decode({ type: 'session.closed', reason: 'backend_error', diagnostic: { message: 'protocol_version missing' } });
    expect(closed.lifecycle).toMatchObject({ type: 'session.closed', reason: 'backend_error', message: 'protocol_version missing' });
    const committed = { type: 'response.unit.committed', input_id: 'unit_001' };
    expect(c.decode(committed).events).toEqual([committed]);
  });

  it('decode：网关顶层 error 帧 → 生命周期 closed（reason=error.code，message=error.message）', () => {
    const c = codec();
    for (const [code, message] of [['session_failed', 'server rejected WebSocket connection: HTTP 403'], ['worker_busy', 'no idle worker'], ['queue_full', 'queue is full']] as const) {
      const frame = { type: 'error', error: { code, message, type: 'server_error' } };
      expect(c.decode(frame)).toEqual({ events: [], lifecycle: { type: 'session.closed', reason: code, message, raw: frame } });
    }
    expect(c.decode({ type: 'error', error: 'boom' }).lifecycle).toMatchObject({ reason: 'backend_error', message: 'boom' });
    expect(c.decode({ type: 'error', message: 'bad payload' }).lifecycle).toMatchObject({ reason: 'backend_error', message: 'bad payload' });
    expect(c.decode({ type: 'error', error: { code: 'x' } }).lifecycle).toMatchObject({
      reason: 'x',
      message: '{"type":"error","error":{"code":"x"}}',
    });
  });

  it('decode：网关排队帧 queued/queue_update/queue_done → 生命周期 session.queue', () => {
    const c = codec();
    const frame = { type: 'session.queued', position: 2, estimated_wait_s: 18.6, ticket_id: 'q_befaa6ff4f44', queue_length: 3 };
    expect(c.decode(frame)).toEqual({
      events: [],
      lifecycle: { type: 'session.queue', phase: 'queued', position: 2, estimatedWaitSeconds: 18.6, queueLength: 3, ticketId: 'q_befaa6ff4f44', raw: frame },
    });
    const update = c.decode({ type: 'session.queue_update', position: 1, estimated_wait_s: 5, queue_length: 2 });
    expect(update.lifecycle).toMatchObject({ type: 'session.queue', phase: 'update', position: 1, estimatedWaitSeconds: 5, queueLength: 2 });
    expect(update.lifecycle).not.toHaveProperty('ticketId');
    expect(c.decode({ type: 'session.queue_done' })).toEqual({ events: [], lifecycle: { type: 'session.queue', phase: 'done', raw: { type: 'session.queue_done' } } });
    const lifecycle = c.decode({ type: 'session.queue_update', position: 1.5, estimated_wait_s: Number.NaN, queue_length: '3', ticket_id: '  ' }).lifecycle;
    expect(lifecycle).toMatchObject({ type: 'session.queue', phase: 'update' });
    for (const key of ['position', 'estimatedWaitSeconds', 'queueLength', 'ticketId']) expect(lifecycle).not.toHaveProperty(key);
    expect(c.decode({ type: 'session.queue_update', position: 0, estimated_wait_s: 0, queue_length: 0 }).lifecycle).toMatchObject({ position: 0, estimatedWaitSeconds: 0, queueLength: 0 });
  });

  it('decode：response.unit.started → 内部 unit.started（tool_events 归属台账）', () => {
    const c = codec();
    const result = c.decode({ type: 'response.unit.started', input_id: 'unit_003', unit_index: 3, tool_events: [{ type: 'tool_result', tool_call_id: 'tc_000001' }] });
    expect(result.events).toEqual([{ type: 'response.unit.started', input_id: 'unit_003', unit_index: 3, tool_events: [{ type: 'tool_result', tool_call_id: 'tc_000001' }] }]);
    expect(c.decode({ type: 'response.unit.started', input_id: null, unit_index: 0, tool_events: [] }).events).toEqual([
      { type: 'response.unit.started', input_id: null, unit_index: 0, tool_events: [] },
    ]);
  });

  it('decode：response.non_spoken.end → 内部 non_spoken.end（lane 终止）', () => {
    expect(codec().decode({ type: 'response.non_spoken.end', unit_index: 5, reason: 'no_action' }).events).toEqual([
      { type: 'response.non_spoken.end', unit_index: 5, reason: 'no_action' },
    ]);
  });

  it('decode：tool_call 新形状（begin 无 name 不译 / delta steps 批 / done 取 call / 错误帧转 aborted）', () => {
    const c = codec();
    expect(c.decode({ type: 'response.tool_call.begin', tool_call_id: 'tc_000001', unit_index: 4 }).events).toHaveLength(0);
    expect(c.decode({ type: 'response.tool_call.delta', tool_call_id: 'tc_000001', unit_index: 4, steps: [{ kind: 'pending' }, { kind: 'text', text: '{"requ' }, { kind: 'text', text: 'est"' }] }).events)
      .toEqual([{ type: 'response.tool_call.delta', tool_call_id: 'tc_000001', args_delta: '{"request"' }]);
    expect(c.decode({ type: 'response.tool_call.delta', tool_call_id: 'tc_000001', unit_index: 4, steps: [{ kind: 'pending' }] }).events).toHaveLength(0);
    expect(c.decode({ type: 'response.tool_call.done', tool_call_id: 'tc_000001', unit_index: 4, full_text: '<|tool_call|>…', call: { name: 'delegate_task', arguments: { request: '查天气' } } }).events)
      .toEqual([{ type: 'response.tool_call.done', tool_call_id: 'tc_000001', name: 'delegate_task', args_raw: '{"request":"查天气"}' }]);
    expect(c.decode({ type: 'response.tool_call.done', tool_call_id: 'tc_000002', unit_index: 4, full_text: 'x', call: { name: 'show_card', arguments: '{"a":1}' } }).events)
      .toEqual([{ type: 'response.tool_call.done', tool_call_id: 'tc_000002', name: 'show_card', args_raw: '{"a":1}' }]);
    expect(c.decode({ type: 'response.tool_call.done', tool_call_id: 'tc_000003', unit_index: 4, error: 'aborted' }).events)
      .toEqual([{ type: 'response.tool_call.aborted', tool_call_id: 'tc_000003', stage: 'args', reason: 'aborted', source: 'done_error', unit_index: 4 }]);
  });

  it('decode：两种 abort 形态归一为 response.tool_call.aborted（stage 按是否已检出完整调用判定）', () => {
    const c = codec();
    c.decode({ type: 'response.tool_call.delta', tool_call_id: 'tc_000010', unit_index: 7, steps: [{ kind: 'text', text: '<function name="show_card"><param name="card">{"type": "list",' }] });
    expect(c.decode({ type: 'response.tool_call.done', tool_call_id: 'tc_000010', unit_index: 8, error: 'aborted' }).events).toEqual([
      { type: 'response.tool_call.aborted', tool_call_id: 'tc_000010', stage: 'args', reason: 'aborted', source: 'done_error', name: 'show_card', unit_index: 8 },
    ]);
    expect(c.decode({ type: 'response.tool_call.done', tool_call_id: 'tc_000011', error: 'incomplete_bpe_at_stream_end' }).events).toEqual([
      { type: 'response.tool_call.aborted', tool_call_id: 'tc_000011', stage: 'args', reason: 'incomplete_bpe_at_stream_end', source: 'done_error' },
    ]);
    expect(c.decode({ type: 'response.tool_call.abort', tool_call_id: 'tc_000012' }).events).toEqual([
      { type: 'response.tool_call.aborted', tool_call_id: 'tc_000012', stage: 'args', reason: 'aborted', source: 'abort' },
    ]);
    c.decode({ type: 'response.tool_call.done', tool_call_id: 'tc_000013', call: { name: 'delegate_task', arguments: { message: '查天气' } } });
    expect(c.decode({ type: 'response.tool_call.abort', tool_call_id: 'tc_000013', unit_index: 9 }).events).toEqual([
      { type: 'response.tool_call.aborted', tool_call_id: 'tc_000013', stage: 'executing', reason: 'aborted', source: 'abort', name: 'delegate_task', unit_index: 9 },
    ]);
  });

  it('decode：think begin/delta/end → 内部 think 事件', () => {
    const c = codec();
    expect(c.decode({ type: 'response.think.begin', unit_index: 3 }).events).toEqual([{ type: 'response.think.begin', unit_index: 3 }]);
    expect(c.decode({ type: 'response.think.delta', delta: '我需要先判断' }).events).toEqual([{ type: 'response.think.delta', delta: '我需要先判断' }]);
    expect(c.decode({ type: 'response.think.delta', unit_index: 3, steps: [{ kind: 'pending' }, { kind: 'text', text: '用户要' }] }).events).toEqual([{ type: 'response.think.delta', delta: '用户要', unit_index: 3 }]);
    expect(c.decode({ type: 'response.think.delta', steps: [{ kind: 'pending' }] }).events).toHaveLength(0);
    expect(c.decode({ type: 'response.think.end' }).events).toEqual([{ type: 'response.think.end' }]);
  });

  it('decode：spoken.delta 新形状（steps 批文本 / audio 帧）归一化为内部 {text, audio?}', () => {
    const c = codec();
    expect(c.decode({ type: 'response.spoken.delta', unit_index: 2, steps: [{ kind: 'pending' }, { kind: 'text', text: '你好' }] }).events)
      .toEqual([{ type: 'response.spoken.delta', text: '你好', unit_index: 2 }]);
    expect(c.decode({ type: 'response.spoken.delta', unit_index: 2, audio: 'QUJD', sample_rate: 24000 }).events)
      .toEqual([{ type: 'response.spoken.delta', text: '', audio: 'QUJD', unit_index: 2 }]);
    expect(c.decode({ type: 'response.spoken.delta', unit_index: 2, steps: [{ kind: 'pending' }] }).events).toHaveLength(0);
    const legacy = { type: 'response.spoken.delta', text: '旧形状' };
    expect(c.decode(legacy).events).toEqual([legacy]);
  });
});
