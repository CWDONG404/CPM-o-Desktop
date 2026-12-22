/**
 * o5-adapter × semantic-v4 单测（O5 v4 规格 §4–§6）：
 * - semantic-v3 init 与 v4 接入前逐字节一致（快照取自 HEAD 基线代码实跑：同配置下改造前后 JSON.stringify 完全相同）；
 * - v4 buildInit：protocol_version '4'、builtin / 本机 WAV → base64、decoding_policy、checkpoint / unit_policy 照发；
 * - 音频错误路径（v4 空 TTS / 文件不存在，v3 填 builtin:）：buildInit 抛 InitAudioError、initAudioProblem 给原因；
 * - textChannelSupported（v4 要求 fc）、withMediaModeUrl（mode=audio → mode=video）、wire 台账里 v4 init 已摘要化。
 * 夹具一律显式写 dialect：o5-adapter 的缺省协议是 semantic-v5（不再是 v3），不写就测不到 v3 的 init / 音频校验。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import type { SessionInitEvent, ToolDefinition } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as wireLedgerPlugin from '../src/plugins/wire-ledger';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import { InitAudioError, encodePcm16Wav, loadInitAudio, withMediaModeUrl } from '../src/plugins/o5-adapter';

const contexts: Context[] = [];
const tempDirs: string[] = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));
const BUILTIN = 'builtin:ref_minicpm_signature_fix.wav';
const BUILTIN_SHA256 = 'b5b40ca8879bf167f357d495fac44f660d9ee0c67c71c7723745698b23415c4b';

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function createCtx(config: Record<string, unknown> = {}, withLedger = false): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  if (withLedger) ctx.plugin(wireLedgerPlugin);
  await ctx.start();
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'ws://o5.invalid/v1/realtime'); // 只需「已配置」，不会真连
  for (const [key, value] of Object.entries(config)) ctx.configCenter.set('o5-adapter', key, value);
  ctx.plugin(o5AdapterPlugin);
  await tick();
  contexts.push(ctx);
  return ctx;
}

const TOOLS: ToolDefinition[] = [
  { type: 'function', function: { name: 'web_search', description: '搜', parameters: { type: 'object' } } },
  { type: 'function', function: { name: 'delegate_task', description: '委派', parameters: { type: 'object' } } },
  { type: 'function', function: { name: 'show_card', description: '卡', parameters: { type: 'object' } } },
  { type: 'function', function: { name: 'calculate', description: '算', parameters: { type: 'object' } } },
];

/** 快照：HEAD（v4 接入前）基线代码在同一配置下的 JSON.stringify(buildInit(...))。 */
const V3_FULL_SNAPSHOT =
  '{"type":"session.init","protocol_version":"3","mode":"full_duplex","fc_duplex":true,"generate_audio":true,"system":{"segments":[' +
  '{"kind":"text","text":"壳段一\\n"},{"kind":"text","text":"壳段二\\n"},{"kind":"audio","audio":{"source":"path","file_path":"/srv/ref06.wav"}},' +
  '{"kind":"text","text":"任务提示词\\n\\n记忆段"}],"tools":[' +
  '{"type":"function","function":{"name":"show_card","description":"卡","parameters":{"type":"object"}}},' +
  '{"type":"function","function":{"name":"web_search","description":"搜","parameters":{"type":"object"}}},' +
  '{"type":"function","function":{"name":"calculate","description":"算","parameters":{"type":"object"}}},' +
  '{"type":"function","function":{"name":"delegate_task","description":"委派","parameters":{"type":"object"}}}]},' +
  '"checkpoint_profile_id":"p-0930","unit_policy":{"non_spoken_budgets_while_listening":[45]},"config":{"non_spoken_scheduling":"latency"},' +
  '"tts_prompt_audio":{"source":"path","file_path":"/srv/tts.wav"}}';
const V3_FC_OFF_SNAPSHOT =
  '{"type":"session.init","protocol_version":"3","mode":"full_duplex","fc_duplex":false,"generate_audio":true,"system":{"segments":[' +
  '{"kind":"text","text":"壳\\n"},{"kind":"audio","audio":{"source":"path","file_path":"/srv/ref06.wav"}},{"kind":"text","text":"任务提示词"}],"tools":[]},' +
  '"tts_prompt_audio":{"source":"path","file_path":"/srv/tts.wav"}}';

const sha256 = (b64: string): string => createHash('sha256').update(Buffer.from(b64, 'base64')).digest('hex');

function audioSegment(init: SessionInitEvent) {
  return init.system.segments.find((segment) => segment.kind === 'audio') as Extract<SessionInitEvent['system']['segments'][number], { kind: 'audio' }> | undefined;
}

describe('semantic-v3 init 不变（v4 接入前后逐字节一致）', () => {
  it('完整 v3 配置（壳 / 参考音频 / checkpoint / unit_policy / 调度 / 记忆段）：init 与 wire 帧都和基线一字不差', async () => {
    const ctx = await createCtx({
      dialect: 'semantic-v3',
      systemSegments: ['壳段一', '壳段二\n', '  '],
      systemRefAudioPath: '/srv/ref06.wav',
      ttsPromptAudioPath: '/srv/tts.wav',
      checkpointProfileId: ' p-0930 ',
      unitPolicy: { non_spoken_budgets_while_listening: [45] },
      nonSpokenScheduling: 'latency',
    });
    ctx.o5.resetTransport({ fc: true });
    const init = ctx.o5.buildInit({ taskPrompt: '任务提示词', tools: TOOLS, memoryText: '记忆段' });
    expect(JSON.stringify(init)).toBe(V3_FULL_SNAPSHOT);
    // wire：v3 信封（type 外提、其余进 payload），payload 的字段与顺序同 init
    const wire = o5AdapterPlugin.createWireCodec('semantic-v3').encode(init);
    expect(JSON.stringify(wire)).toBe(`{"type":"session.init","payload":${V3_FULL_SNAPSHOT.replace('{"type":"session.init",', '{')}}`);
    expect(ctx.o5.initAudioProblem()).toBeUndefined();
  });

  it('关工具调用（fc=false）的 v3 init 同样不变（不带 checkpoint / config）', async () => {
    const ctx = await createCtx({ dialect: 'semantic-v3', systemSegments: ['壳'], systemRefAudioPath: '/srv/ref06.wav', ttsPromptAudioPath: '/srv/tts.wav', checkpointProfileId: 'p1' });
    ctx.o5.resetTransport({ fc: false });
    expect(JSON.stringify(ctx.o5.buildInit({ taskPrompt: '任务提示词', tools: TOOLS }))).toBe(V3_FC_OFF_SNAPSHOT);
  });

});

describe('semantic-v4 buildInit', () => {
  it('builtin 参考音频：protocol_version 4、两处音频 base64 WAV（原字节，sha 不变）、config 带 decoding_policy', async () => {
    const ctx = await createCtx({
      dialect: 'semantic-v4',
      systemSegments: [],
      systemRefAudioPath: BUILTIN,
      ttsPromptAudioPath: ` ${BUILTIN} `,
      checkpointProfileId: '',
      unitPolicy: { non_spoken_budgets_while_listening: [45] },
    });
    ctx.o5.resetTransport({ fc: true });
    expect(ctx.o5.dialect).toBe('semantic-v4');
    const init = ctx.o5.buildInit({ taskPrompt: '任务提示词', tools: TOOLS });
    expect(init.protocol_version).toBe('4');
    expect(init).not.toHaveProperty('checkpoint_profile_id');
    expect(init.unit_policy).toEqual({ non_spoken_budgets_while_listening: [45] });
    expect(init.config).toEqual({ non_spoken_scheduling: 'quality', decoding_policy: 'constrained_decoding' });
    const ref = audioSegment(init)!.audio;
    expect(ref).toMatchObject({ source: 'base64', format: 'wav' });
    expect(ref.source === 'base64' && sha256(ref.data)).toBe(BUILTIN_SHA256);
    expect(init.tts_prompt_audio?.source === 'base64' && sha256(init.tts_prompt_audio.data)).toBe(BUILTIN_SHA256);
    // segments 布局：[ref audio, task]（无壳）
    expect(init.system.segments.map((segment) => segment.kind)).toEqual(['audio', 'text']);
    expect(ctx.o5.initAudioProblem()).toBeUndefined();
  });

  it('decodingPolicy=raise_protocol_error 原样写进 config；checkpointProfileId 填了照发（v4 下是断言）', async () => {
    const ctx = await createCtx({ dialect: 'semantic-v4', ttsPromptAudioPath: BUILTIN, decodingPolicy: 'raise_protocol_error', checkpointProfileId: '0930-mergeall-iter300' });
    ctx.o5.resetTransport({ fc: true });
    const init = ctx.o5.buildInit({ taskPrompt: 't', tools: [] });
    expect(init.checkpoint_profile_id).toBe('0930-mergeall-iter300');
    expect(init.config).toEqual({ non_spoken_scheduling: 'quality', decoding_policy: 'raise_protocol_error' });
    // System 参考音频留空 = 不带音频段（task_only，同 v3）
    expect(audioSegment(init)).toBeUndefined();
  });

  it('本机 WAV（绝对路径，44.1k 双声道）：转成 16k 单声道 PCM16 后 base64 上传', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-o5v4-adapter-'));
    tempDirs.push(dir);
    const file = path.join(dir, 'ref.wav');
    const stereo = encodePcm16Wav(new Float32Array(441).fill(0.2), 44_100);
    stereo.writeUInt16LE(2, 22); // 声道数改 2（块对齐 / 字节率随之）：数据按双声道解读
    stereo.writeUInt16LE(4, 32);
    stereo.writeUInt32LE(44_100 * 4, 28);
    fs.writeFileSync(file, stereo);
    const ctx = await createCtx({ dialect: 'semantic-v4', systemRefAudioPath: file, ttsPromptAudioPath: file });
    ctx.o5.resetTransport({ fc: true });
    const init = ctx.o5.buildInit({ taskPrompt: 't', tools: [] });
    const ref = audioSegment(init)!.audio;
    const bytes = Buffer.from(ref.source === 'base64' ? ref.data : '', 'base64');
    expect(bytes.readUInt32LE(24)).toBe(16_000);
    expect(bytes.readUInt16LE(22)).toBe(1);
  });

  it('关工具调用（fc=false）：config 只带 decoding_policy（实测 K2/K3 同形）、不带调度 / checkpoint / unit_policy；wire 帧带 system_prompt + voice 垫片', async () => {
    const ctx = await createCtx({
      dialect: 'semantic-v4',
      systemSegments: ['壳'],
      systemRefAudioPath: BUILTIN,
      ttsPromptAudioPath: BUILTIN,
      checkpointProfileId: 'p-0930',
      unitPolicy: { non_spoken_budgets_while_listening: [45] },
    });
    ctx.o5.resetTransport({ fc: false });
    const init = ctx.o5.buildInit({ taskPrompt: '任务提示词', tools: TOOLS });
    expect(init).toMatchObject({ protocol_version: '4', fc_duplex: false, system: { tools: [] } });
    expect(init.config).toEqual({ decoding_policy: 'constrained_decoding' });
    expect(init).not.toHaveProperty('checkpoint_profile_id');
    expect(init).not.toHaveProperty('unit_policy');
    ctx.configCenter.set('o5-adapter', 'decodingPolicy', 'raise_protocol_error');
    expect(ctx.o5.buildInit({ taskPrompt: '任务提示词', tools: TOOLS }).config).toEqual({ decoding_policy: 'raise_protocol_error' });
    const codec = o5AdapterPlugin.createWireCodec('semantic-v4');
    const wire = codec.encode(init) as { payload: { system_prompt: string; voice: Record<string, string> } };
    expect(wire.payload.system_prompt).toBe('壳\n任务提示词');
    // 6 秒 16k float32 = 384000 字节
    expect(Buffer.from(wire.payload.voice.ref_audio_base64!, 'base64').length).toBeGreaterThan(380_000);
    expect(Object.keys(wire.payload.voice)).toEqual(['ref_audio_base64', 'tts_ref_audio_base64']);
  });
});

describe('init 音频错误路径（不静默兜底，原因可读）', () => {
  it('v4 生成音频但 TTS Prompt 音频为空：buildInit 抛 InitAudioError，initAudioProblem 指路 builtin:', async () => {
    const ctx = await createCtx({ dialect: 'semantic-v4', systemRefAudioPath: BUILTIN });
    ctx.o5.resetTransport({ fc: true });
    expect(() => ctx.o5.buildInit({ taskPrompt: 't', tools: [] })).toThrow(InitAudioError);
    expect(ctx.o5.initAudioProblem()).toMatch(/semantic-v4 生成音频需要 TTS Prompt 音频.*builtin:ref_minicpm_signature_fix\.wav/);
    // 关掉生成音频就不需要 TTS Prompt
    ctx.configCenter.set('o5-adapter', 'generateAudio', false);
    expect(ctx.o5.initAudioProblem()).toBeUndefined();
    expect(ctx.o5.buildInit({ taskPrompt: 't', tools: [] })).not.toHaveProperty('tts_prompt_audio');
  });

  it('v4 本机文件不存在 / 相对路径：原因里带配置键名，initAudioIssue / InitAudioError 带 field（出错的配置键）', async () => {
    const ctx = await createCtx({ dialect: 'semantic-v4', ttsPromptAudioPath: '/no/such/ref.wav' });
    expect(ctx.o5.initAudioProblem()).toMatch(/TTS Prompt 音频（o5-adapter\.ttsPromptAudioPath）找不到本机文件 \/no\/such\/ref\.wav/);
    expect(ctx.o5.initAudioIssue()).toMatchObject({ field: 'o5-adapter.ttsPromptAudioPath' });
    ctx.o5.resetTransport({ fc: true });
    let thrown: unknown;
    try { ctx.o5.buildInit({ taskPrompt: 't', tools: [] }); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(InitAudioError);
    expect((thrown as InitAudioError).field).toBe('o5-adapter.ttsPromptAudioPath');
    ctx.configCenter.set('o5-adapter', 'ttsPromptAudioPath', BUILTIN);
    ctx.configCenter.set('o5-adapter', 'systemRefAudioPath', 'ref06.wav');
    expect(ctx.o5.initAudioProblem()).toMatch(/System 参考音频（o5-adapter\.systemRefAudioPath）「ref06\.wav」不是绝对路径/);
    expect(ctx.o5.initAudioIssue()?.field).toBe('o5-adapter.systemRefAudioPath');
    // TTS 留空（生成音频开着）同样落在 TTS 键上
    ctx.configCenter.set('o5-adapter', 'systemRefAudioPath', '');
    ctx.configCenter.set('o5-adapter', 'ttsPromptAudioPath', '');
    expect(ctx.o5.initAudioIssue()).toMatchObject({ message: expect.stringMatching(/生成音频需要/), field: 'o5-adapter.ttsPromptAudioPath' });
  });

  it('参考音频要转换时：每次组装 init（每次开会话）告警一次——体检 / 预检先填了缓存也照样告警，预检本身不告警', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-o5v4-warn-'));
    tempDirs.push(dir);
    const file = path.join(dir, 'ref-44k.wav');
    fs.writeFileSync(file, encodePcm16Wav(new Float32Array(441).fill(0.1), 44_100));
    // 体检路径同款：不传 warn 先读一遍（填缓存）
    loadInitAudio(file, { label: '体检' });
    const ctx = await createCtx({ dialect: 'semantic-v4', ttsPromptAudioPath: file });
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined);
    const warnings = (): string[] => warn.mock.calls.map((call) => String(call[0]));
    expect(ctx.o5.initAudioProblem()).toBeUndefined();
    expect(warnings()).toEqual([]);
    ctx.o5.resetTransport({ fc: true });
    ctx.o5.buildInit({ taskPrompt: 't', tools: [] });
    ctx.o5.buildInit({ taskPrompt: 't', tools: [] });
    expect(warnings()).toHaveLength(2);
    expect(warnings()[0]).toMatch(/TTS Prompt 音频（o5-adapter\.ttsPromptAudioPath）.*44100 Hz 1 声道 PCM16，已转成 16 kHz 单声道 PCM16/);
  });

  it('v3 填 builtin:：启动即报错（v3 需要部署服务器上的路径）；不生成音频时 TTS 键不检查；realtime-plain 不报', async () => {
    const ctx = await createCtx({ dialect: 'semantic-v3', ttsPromptAudioPath: BUILTIN });
    ctx.o5.resetTransport({ fc: true });
    expect(() => ctx.o5.buildInit({ taskPrompt: 't', tools: [] })).toThrow(/semantic-v3 需要部署服务器上的路径：TTS Prompt 音频/);
    expect(ctx.o5.initAudioProblem()).toMatch(/semantic-v3 需要部署服务器上的路径/);
    expect(ctx.o5.initAudioIssue()?.field).toBe('o5-adapter.ttsPromptAudioPath');
    ctx.configCenter.set('o5-adapter', 'generateAudio', false);
    expect(ctx.o5.initAudioProblem()).toBeUndefined();
    ctx.configCenter.set('o5-adapter', 'systemRefAudioPath', BUILTIN);
    expect(ctx.o5.initAudioProblem()).toMatch(/System 参考音频（o5-adapter\.systemRefAudioPath）填的是 builtin:/);
    expect(ctx.o5.initAudioIssue()?.field).toBe('o5-adapter.systemRefAudioPath');
    ctx.configCenter.set('o5-adapter', 'dialect', 'realtime-plain');
    expect(ctx.o5.initAudioProblem()).toBeUndefined();
  });
});

describe('文本通道 / 媒体模式 URL', () => {
  it('textChannelSupported = standaloneEnabled × 方言：v3 否；v4 只在工具调用开着的会话；gpt-live 恒是；总开关关着（默认）一律否', async () => {
    const ctx = await createCtx();
    // 总开关默认关：方言再支持也不发（standaloneDialectSupported 仍如实反映方言能力）
    ctx.configCenter.set('o5-adapter', 'dialect', 'semantic-v4');
    ctx.o5.resetTransport({ fc: true });
    expect(ctx.o5.standaloneDialectSupported).toBe(true);
    expect(ctx.o5.textChannelSupported).toBe(false);
    ctx.configCenter.set('o5-adapter', 'standaloneEnabled', true);
    ctx.configCenter.set('o5-adapter', 'dialect', 'semantic-v3');
    ctx.o5.resetTransport({ fc: true });
    expect(ctx.o5.standaloneDialectSupported).toBe(false);
    expect(ctx.o5.textChannelSupported).toBe(false);
    ctx.configCenter.set('o5-adapter', 'dialect', 'semantic-v4');
    ctx.o5.resetTransport({ fc: true });
    expect(ctx.o5.textChannelSupported).toBe(true);
    ctx.o5.resetTransport({ fc: false });
    expect(ctx.o5.standaloneDialectSupported).toBe(false);
    expect(ctx.o5.textChannelSupported).toBe(false);
    ctx.configCenter.set('o5-adapter', 'dialect', 'gpt-live');
    ctx.o5.resetTransport({ fc: false });
    expect(ctx.o5.textChannelSupported).toBe(true);
    ctx.configCenter.set('o5-adapter', 'standaloneEnabled', false);
    expect(ctx.o5.standaloneDialectSupported).toBe(true);
    expect(ctx.o5.textChannelSupported).toBe(false);
  });

  it('withMediaModeUrl：audio 原样；video 把 mode=audio 改成 mode=video、没带就追加、别的 mode 不动', () => {
    const v4 = 'wss://203.0.113.10:7029/e/demo-128k-300step/v1/realtime?mode=audio';
    expect(withMediaModeUrl(v4, 'audio')).toBe(v4);
    expect(withMediaModeUrl(v4, 'video')).toBe('wss://203.0.113.10:7029/e/demo-128k-300step/v1/realtime?mode=video');
    expect(withMediaModeUrl('wss://h/v1/realtime?token=x&mode=audio&k=1', 'video')).toBe('wss://h/v1/realtime?token=x&mode=video&k=1');
    expect(withMediaModeUrl('wss://h/v1/realtime', 'video')).toBe('wss://h/v1/realtime?mode=video');
    expect(withMediaModeUrl('wss://h/v1/realtime?a=1', 'video')).toBe('wss://h/v1/realtime?a=1&mode=video');
    expect(withMediaModeUrl('wss://h/v1/realtime?mode=video', 'video')).toBe('wss://h/v1/realtime?mode=video');
    expect(withMediaModeUrl('wss://h/v1/realtime?mode=audiox', 'video')).toBe('wss://h/v1/realtime?mode=audiox');
    expect(withMediaModeUrl('', 'video')).toBe('');
  });

  it('v4 视频会话的连接地址带 mode=video（部署给的地址自带 ?mode=audio）', async () => {
    const ctx = await createCtx({ dialect: 'semantic-v4', backendWsUrl: 'wss://h/e/x/v1/realtime?mode=audio' });
    ctx.o5.resetTransport({ mediaMode: 'video' });
    expect(ctx.o5.ws.endpoint).toBe('wss://h/e/x/v1/realtime?mode=video');
    ctx.o5.resetTransport({ mediaMode: 'audio' });
    expect(ctx.o5.ws.endpoint).toBe('wss://h/e/x/v1/realtime?mode=audio');
  });
});

describe('wire 台账：v4 init 落账后不含原始 base64', () => {
  it('上行 init 的两处 base64 WAV 摘要化成 {__media, kind:audio}', async () => {
    const ctx = await createCtx({ dialect: 'semantic-v4', systemRefAudioPath: BUILTIN, ttsPromptAudioPath: BUILTIN }, true);
    ctx.o5.resetTransport({ fc: true });
    ctx.o5.setSession('sess-v4');
    const init = ctx.o5.buildInit({ taskPrompt: '任务提示词', tools: [] });
    ctx.o5.ws.send(init); // 未连接：进 outbox，onOutbound 照常落账
    const rows = ctx.wireLedger.listEvents({ sessionId: 'sess-v4', eventType: 'session.init' });
    expect(rows).toHaveLength(1);
    const data = audioSegment(init)!.audio;
    const raw = data.source === 'base64' ? data.data : '';
    expect(raw.length).toBeGreaterThan(200_000);
    expect(rows[0]!.eventJson).not.toContain(raw.slice(100, 400));
    expect(rows[0]!.eventJson.length).toBeLessThan(4_000);
    const stored = JSON.parse(rows[0]!.eventJson) as SessionInitEvent & { system: { segments: Array<{ audio?: { data: unknown } }> } };
    expect(stored.system.segments[0]!.audio!.data).toMatchObject({ __media: true, kind: 'audio' });
    expect((stored.tts_prompt_audio as unknown as { data: unknown }).data).toMatchObject({ __media: true, kind: 'audio' });
    expect(stored.tts_prompt_audio).toMatchObject({ source: 'base64', format: 'wav' });
  });
});
