/**
 * eval-bridge 纯单元：帧解析 / 下行有界队列 / 重采样 / 桥时钟 / 指标→span 映射 / 回合跟踪 / CLI 参数 / 参数优先级。
 * 不起任何网络与插件容器（真实链路见 eval-bridge.test.ts）。
 */
import { describe, expect, it } from 'vitest';
import { METRIC_KIND } from '@cpmo/protocol';
import { METRIC_KIND_DELEGATION_ROUTE } from '../src/plugins/interaction-bridge/delegation-router';
import {
  BridgeClock,
  HeartbeatMonitor,
  LinearResampler,
  OutQueue,
  SegmentTracker,
  USER_VAD_HANGOVER_MS,
  USER_VAD_THRESHOLD_DBFS,
  UserSpeechVad,
  ENV_HARNESS_MODE,
  ENV_HARNESS_MODE_LEGACY,
  ENV_HARNESS_VERSION,
  ENV_HARNESS_VERSION_LEGACY,
  EVAL_BRIDGE_MODE,
  evalBridgeConfigSpec,
  isEvalBridgeMode,
  parseEvalBridgeArgs,
  parseInboundFrame,
  pcm16DurationMs,
  redactUrl,
  resolveEvalBridgeOptions,
  spanFromMetric,
  toolDoneFromMetric,
  type OutboundFrame,
} from '../src/plugins/eval-bridge';

/** 测试用写口：可控的 writable / bufferedAmount，记录写出的帧。 */
function fakeSink(): { sink: { writable: boolean; bufferedAmount: number; send(data: string): void }; sent: Array<Record<string, unknown>> } {
  const sent: Array<Record<string, unknown>> = [];
  const sink = {
    writable: true,
    bufferedAmount: 0,
    send: (data: string) => {
      sent.push(JSON.parse(data) as Record<string, unknown>);
    },
  };
  return { sink, sent };
}

const audioFrame = (tag: string): { type: 'audio.out'; pcm: string } => ({ type: 'audio.out', pcm: tag });

describe('eval-bridge · 帧解析', () => {
  it('只认带字符串 type 的 JSON 对象（字符串 / Buffer 都收）', () => {
    expect(parseInboundFrame('{"type":"text","text":"你好"}')).toEqual({ type: 'text', text: '你好' });
    expect(parseInboundFrame(Buffer.from('{"type":"control","action":"close"}'))).toEqual({ type: 'control', action: 'close' });
    expect(parseInboundFrame('not json')).toBeUndefined();
    expect(parseInboundFrame('[1,2]')).toBeUndefined();
    expect(parseInboundFrame('{"text":"no type"}')).toBeUndefined();
    expect(parseInboundFrame('{"type":""}')).toBeUndefined();
  });

  it('日志里不泄露一次性会话令牌', () => {
    expect(redactUrl('wss://eval.example.com/bridge/v1/sessions/tok_abcdefgh123')).toBe('wss://eval.example.com/bridge/v1/sessions/tok…123');
    expect(redactUrl('wss://eval.example.com/bridge/v1/sessions/abc')).toBe('wss://eval.example.com/bridge/v1/sessions/***');
  });
});

describe('eval-bridge · 下行有界队列', () => {
  it('控制帧优先于音频；底层缓冲超高水位时音频留到下一拍', () => {
    const { sink, sent } = fakeSink();
    const queue = new OutQueue({ highWaterBytes: 100, flushIntervalMs: 5 });
    sink.bufferedAmount = 1_000; // 底层积压
    queue.attach(sink);
    queue.pushAudio(audioFrame('a1'), 100);
    queue.pushControl({ type: 'state', state: 'speak' });
    expect(sent.map((frame) => frame.type)).toEqual(['state']); // 控制帧照发，音频等
    expect(queue.queuedAudioMs).toBe(100);
    sink.bufferedAmount = 0;
    queue.flush();
    expect(sent.map((frame) => frame.type)).toEqual(['state', 'audio.out']);
    expect(queue.queuedAudioMs).toBe(0);
  });

  it('排队音频超过预算（5 s）丢最旧并回调；未挂写口时一直排队', () => {
    const drops: Array<[number, number]> = [];
    const queue = new OutQueue({ maxAudioMs: 5_000, onAudioDropped: (dropped, queued) => drops.push([dropped, queued]) });
    for (let i = 0; i < 60; i += 1) queue.pushAudio(audioFrame(`f${i}`), 100); // 6 s
    expect(queue.queuedAudioMs).toBe(5_000);
    expect(queue.droppedAudioMs).toBe(1_000);
    expect(drops.length).toBeGreaterThan(0);
    const { sink, sent } = fakeSink();
    queue.attach(sink);
    expect(sent).toHaveLength(50);
    expect(sent[0]!.pcm).toBe('f10'); // 最旧的 10 帧被丢
    expect(queue.pending).toBe(0);
  });

  it('不可写时帧排队，clear 清空', () => {
    const { sink, sent } = fakeSink();
    sink.writable = false;
    const queue = new OutQueue();
    queue.attach(sink);
    queue.pushControl({ type: 'speech.start', segment_id: 'seg_1' });
    queue.pushAudio(audioFrame('x'), 20);
    expect(sent).toHaveLength(0);
    expect(queue.pending).toBe(2);
    queue.clear();
    expect(queue.pending).toBe(0);
    expect(queue.queuedAudioMs).toBe(0);
  });
});

describe('eval-bridge · 心跳判死', () => {
  it('按周期计数：连续两个周期无入站活动才判死，活动归零；宿主机休眠醒来只算一拍', () => {
    const monitor = new HeartbeatMonitor();
    monitor.noteActivity();
    expect(monitor.tick()).toBe(false); // 周期内有活动
    expect(monitor.tick()).toBe(false); // 第一个空周期
    expect(monitor.idleTicks).toBe(1);
    monitor.noteActivity(); // 对端 pong 回来了
    expect(monitor.tick()).toBe(false);
    expect(monitor.idleTicks).toBe(0);
    // 休眠 14 分钟醒来：定时器只补一拍，墙钟差多大都不算——只有再连续一个空周期才判死
    expect(monitor.tick()).toBe(false);
    expect(monitor.tick()).toBe(true);
    monitor.reset();
    expect(monitor.idleTicks).toBe(0);
    expect(new HeartbeatMonitor(1).tick()).toBe(true);
  });
});

describe('eval-bridge · 重采样与时长', () => {
  it('16k→24k 跨块连续、长期 3:2；同速率直通', () => {
    const up = new LinearResampler(16_000, 24_000);
    let outBytes = 0;
    for (let block = 0; block < 10; block += 1) {
      const pcm = Buffer.alloc(320); // 10 ms @16k
      for (let i = 0; i < 160; i += 1) pcm.writeInt16LE(Math.round(8_000 * Math.sin((2 * Math.PI * 440 * (block * 160 + i)) / 16_000)), i * 2);
      outBytes += up.push(new Uint8Array(pcm)).length;
    }
    expect(Math.abs(outBytes - 320 * 10 * 1.5)).toBeLessThanOrEqual(4);
    const same = new LinearResampler(24_000, 24_000);
    const input = new Uint8Array([1, 0, 2, 0]);
    expect(same.passthrough).toBe(true);
    expect(same.push(input)).toBe(input);
    expect(() => new LinearResampler(0, 16_000)).toThrow();
  });

  it('s16le 字节数 → 毫秒', () => {
    expect(pcm16DurationMs(3_200, 16_000)).toBe(100);
    expect(pcm16DurationMs(9_600, 24_000)).toBe(200);
  });
});

describe('eval-bridge · 桥时钟与 span 映射', () => {
  it('span：指标 ts 是终点、value 是时长；白名单外返回 undefined；tool_call_ms 给出 tool.done 终态', () => {
    const clock = new BridgeClock();
    const origin = Date.now();
    const llm = spanFromMetric({ ts: origin + 1_500, kind: METRIC_KIND.DELEGATION_LLM, refId: 'task_1', value: 400, payload: { round: 1 } }, clock);
    expect(llm).toMatchObject({ type: 'span', name: 'model_call', attrs: { task_id: 'task_1', round: 1 } });
    expect(llm!.end_ms - llm!.start_ms).toBe(400);
    expect(llm!.start_ms).toBeGreaterThanOrEqual(1_000);
    const tool = spanFromMetric({ ts: origin + 2_000, kind: METRIC_KIND.DELEGATION_TOOL, refId: 'task_1', value: 50, payload: { name: 'web_search' } }, clock);
    expect(tool).toMatchObject({ name: 'tool_exec', attrs: { name: 'web_search', surface: 'background' } });
    const route = spanFromMetric({ ts: origin + 2_000, kind: METRIC_KIND_DELEGATION_ROUTE, value: 30, payload: { decision: 'new' } }, clock);
    expect(route).toMatchObject({ name: 'planning', attrs: { phase: 'route', decision: 'new' } });
    // 前台语音模型也报 model_call（surface=frontend）：unit RTT / 首响，否则平台把前台时延算进 harness 开销
    const rtt = spanFromMetric({ ts: origin + 2_300, kind: METRIC_KIND.UNIT_RTT, refId: 'unit_003', value: 300 }, clock);
    expect(rtt).toMatchObject({ name: 'model_call', attrs: { surface: 'frontend', kind: 'unit_rtt', input_id: 'unit_003' } });
    expect(rtt!.end_ms - rtt!.start_ms).toBe(300);
    // 旧首响指标（回填完成 → 首个 spoken token）不再报 model_call：逐回合 first_response 由 bridge-v1 面按用户锚自报，
    // 这段窗口若也是 model_call 会与之重叠、平台求和扣减时双重扣减 → 改报 planning（不参与扣减）保留可观测性
    const backfill = spanFromMetric({ ts: origin + 3_000, kind: METRIC_KIND.FIRST_RESPONSE, value: 800, payload: { trigger: 'tool_result' } }, clock)!;
    expect(backfill).toMatchObject({ name: 'planning', attrs: { phase: 'backfill_to_speech', trigger: 'tool_result' } });
    expect(backfill.attrs).not.toHaveProperty('surface');
    expect(backfill.end_ms - backfill.start_ms).toBe(800);
    expect(llm!.attrs).toMatchObject({ surface: 'background' });
    expect(spanFromMetric({ ts: origin, kind: METRIC_KIND.SENTENCE, value: 300 }, clock)).toBeUndefined();
    const done = toolDoneFromMetric({
      ts: origin,
      kind: METRIC_KIND.TOOL_CALL,
      refId: 'tc_000001.g2',
      value: 123,
      payload: { name: 'delegate_task', status: 'ok', toolCallId: 'tc_000001.g2' },
    });
    expect(done).toEqual({ callId: 'tc_000001', status: 'ok', latencyMs: 123 });
    expect(toolDoneFromMetric({ ts: origin, kind: METRIC_KIND.TOOL_CALL, refId: 'x', value: 1, payload: { status: 'error' } })?.status).toBe('error');
    expect(toolDoneFromMetric({ ts: origin, kind: METRIC_KIND.SENTENCE, value: 1 })).toBeUndefined();
  });

  it('回合跟踪：同号幂等、换号先收、final 转写只在有文字时发、状态去重；onOpen 每回合一次且 tMs 与 speech.start 一致', () => {
    const frames: OutboundFrame[] = [];
    const opened: Array<{ id: string; turn: number; tMs: number }> = [];
    const tracker = new SegmentTracker({
      clock: new BridgeClock(),
      send: (frame) => frames.push(frame),
      log: () => undefined,
      onOpen: (segment, tMs) => opened.push({ ...segment, tMs }),
    });
    tracker.noteLane('listen');
    tracker.open(1);
    tracker.open(1);
    tracker.appendText('你好');
    tracker.noteLane('speak');
    tracker.open(2); // 换号：先收 seg_1
    tracker.close('turn_eos'); // 收 seg_2（无文字 → 不发 final）
    tracker.close('turn_eos'); // 幂等
    const types = frames.map((frame) => frame.type);
    expect(types).toEqual(['state', 'speech.start', 'state', 'transcript', 'speech.end', 'speech.start', 'speech.end', 'state']);
    expect(frames[3]).toMatchObject({ type: 'transcript', role: 'assistant', text: '你好', final: true, segment_id: 'seg_1' });
    expect(frames.filter((frame) => frame.type === 'state').map((frame) => (frame as { state: string }).state)).toEqual(['listen', 'speak', 'listen']);
    expect(tracker.turns).toBe(2);
    expect(opened.map((item) => [item.id, item.turn])).toEqual([
      ['seg_1', 1],
      ['seg_2', 2],
    ]);
    const starts = frames.filter((frame) => frame.type === 'speech.start') as Array<{ t_ms: number }>;
    expect(opened.map((item) => item.tMs)).toEqual(starts.map((frame) => frame.t_ms));
    expect(tracker.turn).toBeUndefined();
  });

  it('用户说完 VAD：有声帧开段、静音满挂起才结束、结束时刻 = 最后一个有声帧到达时刻（不含挂起）；锚被消费一次；用户仍在说时口播不认领、tool_call 认领', () => {
    expect(USER_VAD_THRESHOLD_DBFS).toBe(-50);
    expect(USER_VAD_HANGOVER_MS).toBe(500);
    const voiced = new Uint8Array(3_200);
    new DataView(voiced.buffer).setInt16(0, 8_000, true);
    for (let i = 2; i < voiced.length; i += 2) voiced.set(voiced.subarray(0, 2), i); // 恒 8000 ≈ −12 dBFS
    const quiet = new Uint8Array(3_200);
    for (let i = 0; i < quiet.length; i += 2) new DataView(quiet.buffer).setInt16(i, 20, true); // 恒 20 ≈ −64 dBFS，低于门限
    const silent = new Uint8Array(3_200);
    const vad = new UserSpeechVad();
    for (let t = 0; t < 1_000; t += 100) expect(vad.push(voiced, t)).toBe(true);
    expect(vad.isOpen).toBe(true);
    expect(vad.pendingEnd).toBeUndefined();
    expect(vad.push(quiet, 1_000)).toBe(false);
    vad.push(silent, 1_300);
    expect(vad.isOpen).toBe(true); // 400 ms < 挂起
    expect(vad.consume(1_350, false)).toBeUndefined(); // 开口太早：不报，也不动这段
    vad.push(silent, 1_400);
    expect(vad.isOpen).toBe(false);
    expect(vad.pendingEnd).toBe(900); // 最后一个有声帧到达时刻，不加挂起
    expect(vad.segments).toBe(1);
    expect(vad.consume(2_000, false)).toBe(900);
    expect(vad.consume(2_100, false)).toBeUndefined(); // 一段只消费一次
    // 第二段：用户说到 3000，tool_call 在 3200 检出（段仍开着）→ 认领；段结束后不再成为锚
    for (let t = 2_500; t <= 3_000; t += 100) vad.push(voiced, t);
    expect(vad.consume(3_200, true)).toBeUndefined();
    vad.push(silent, 3_600);
    expect(vad.isOpen).toBe(false);
    expect(vad.pendingEnd).toBeUndefined();
    // 第三段：没有新帧也能靠 settle 补判结束
    vad.push(voiced, 4_000);
    expect(vad.consume(4_600, false)).toBe(4_000);
    // 新段顶替旧锚：说完 5000 没被消费，又说到 6000 → 锚是 6000
    vad.push(voiced, 5_000);
    vad.push(silent, 5_600);
    expect(vad.pendingEnd).toBe(5_000);
    vad.push(voiced, 6_000);
    vad.push(silent, 6_600);
    expect(vad.pendingEnd).toBe(6_000);
    // 可配：门限 / 挂起
    const loose = new UserSpeechVad({ thresholdDbfs: -70, hangoverMs: 200 });
    expect(loose.push(quiet, 0)).toBe(true);
    loose.push(silent, 200);
    expect(loose.pendingEnd).toBe(0);
  });
});

describe('eval-bridge · CLI 参数与取值优先级', () => {
  it('解析 --url/--session/--reconnect/--config/--db，容忍前置子命令名与 --k=v', () => {
    const args = parseEvalBridgeArgs(['eval-bridge', '--url', 'wss://h/bridge/v1/sessions/t', '--session=ses_1', '--reconnect', '--config', '/tmp/c.json']);
    expect(args).toMatchObject({ url: 'wss://h/bridge/v1/sessions/t', session: 'ses_1', reconnect: true, configFile: '/tmp/c.json', help: false, errors: [] });
    expect(parseEvalBridgeArgs(['--no-reconnect']).reconnect).toBe(false);
    expect(parseEvalBridgeArgs(['-h']).help).toBe(true);
    const bad = parseEvalBridgeArgs(['--url', '--session', 'x', '--bogus']);
    expect(bad.errors).toEqual(['--url 缺少取值', '不认识的参数：--bogus']);
    expect(bad.session).toBe('x');
  });

  it('显式入参 > 环境变量 > 配置；默认 16k/24k/100ms、不重连', () => {
    const config = { ...evalBridgeConfigSpec.defaults, url: 'wss://from-config', reconnect: false };
    const env = { CPM_EVAL_BRIDGE_URL: 'wss://from-env', CPM_EVAL_SESSION_ID: 'ses_env', CPM_EVAL_TOOL_GATEWAY_URL: 'https://gw', CPM_EVAL_BRIDGE_RECONNECT: 'true' };
    expect(resolveEvalBridgeOptions(config, env)).toEqual({
      url: 'wss://from-env',
      sessionId: 'ses_env',
      reconnect: true,
      toolGatewayUrl: 'https://gw',
      inRate: 16_000,
      outRate: 24_000,
      frameMs: 100,
    });
    expect(resolveEvalBridgeOptions(config, env, { url: 'wss://explicit', reconnect: false })).toMatchObject({ url: 'wss://explicit', reconnect: false });
    expect(resolveEvalBridgeOptions(config, {})).toMatchObject({ url: 'wss://from-config', sessionId: '', reconnect: false, toolGatewayUrl: '' });
  });
});

describe('eval-bridge · 产品更名后的环境变量兼容层', () => {
  it('变量名：新名 CPMO_*，旧名 CPM_HARNESS_* 保留', () => {
    expect(ENV_HARNESS_MODE).toBe('CPMO_MODE');
    expect(ENV_HARNESS_MODE_LEGACY).toBe('CPM_HARNESS_MODE');
    expect(ENV_HARNESS_VERSION).toBe('CPMO_VERSION');
    expect(ENV_HARNESS_VERSION_LEGACY).toBe('CPM_HARNESS_VERSION');
  });

  it('模式开关：新名优先 > 旧名回落 > 都没有即不是 eval-bridge 模式', () => {
    expect(isEvalBridgeMode({ CPMO_MODE: EVAL_BRIDGE_MODE })).toBe(true);
    // 旧名回落：仓外脚本与已发布的沙盒组件 hooks 只设旧名
    expect(isEvalBridgeMode({ CPM_HARNESS_MODE: EVAL_BRIDGE_MODE })).toBe(true);
    expect(isEvalBridgeMode({})).toBe(false);
    // 新名存在即以新名为准（新名设成别的模式时，旧名不该把它拉回 eval-bridge）
    expect(isEvalBridgeMode({ CPMO_MODE: 'hybrid', CPM_HARNESS_MODE: EVAL_BRIDGE_MODE })).toBe(false);
    // 新名为空串 / 纯空白视为「没设」，照旧名走
    expect(isEvalBridgeMode({ CPMO_MODE: '  ', CPM_HARNESS_MODE: EVAL_BRIDGE_MODE })).toBe(true);
  });
});
