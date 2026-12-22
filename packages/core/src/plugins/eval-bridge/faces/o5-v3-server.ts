/**
 * O5 Semantic Realtime API v3 服务端 face：harness 当服务端、平台当客户端（镜像平台侧 o5 适配器的 Go 实现：
 * handshake.go / conn_v3.go / events_v3.go；帧形状以真实 O5 网关 v3 的 wire 为准）。
 *
 * 握手：open → session.queue_done；平台 session.init{payload} → 取 system.segments 最后一个 text 段作本回路任务提示词，
 *       tools 非空只记一次 response.warning{code:tools_ignored}（harness 自己的前台工具面，不接平台工具）；
 *       等内部语音模型就绪（60 s）才回 session.created{session_id}，超时 → 顶层 error{code:session_failed} 并关。
 * 上行：input.append{input:{audio:<16000 样本 f32 b64>,input_id}} → f32→pcm16，不足 / 超出 16000 样本补零 / 截断，
 *       整个 unit 作一块喂回路（forkHub 订阅者队列容量 8：同步突发 10 个 100 ms 块必丢 1 块，10-13 联调实测每 unit 丢 100 ms、
 *       74 个平台 unit 只到 66 个；单块喂则 1 平台 unit ↔ 1 内部 unit，编号对齐）；**收到即回** response.unit.committed{input_id,unit_index}（静音 unit 一样 ACK）；
 *       input.tool_result* 一律忽略（记日志）；session.close → 停回路 → session.closed{reason:client_close}。
 * 下行：回路音频 → response.spoken.delta{audio:<24k f32 b64>,sample_rate}；助手转写增量 → spoken.delta{steps:[{kind:text}]}；
 *       O5 语义事件透传：spoken.end（turn_eos 补 full_text；回合开着时 listen = 让位，先补 warning{listen_without_spoken_turn_eos}）、
 *       non_spoken.end、unit.started（tool_events 清空）、think.*；harness 自己执行的工具（含 delegate_task）绝不发 response.tool_call.*。
 */
import { UNIT_PCM16_BYTES } from '@cpmo/protocol';
import { float32Base64ToPcm16, pcm16ToFloat32Base64 } from '../../o5-adapter/pcm';
import type { RelayCore } from '../relay-core';
import { FACE_PEER_CLOSE_WAIT_MS, FACE_READY_TIMEOUT_MS, type FaceDeps, type RelayEvent, type RelayFace, type WireFrame } from './types';

/**
 * 一个平台 unit 喂回路的块数：**1**（整段 16000 样本一次 feedPcm16）。
 * 不切 100 ms 块：forkHub 每订阅者队列容量 FORK_DEFAULT_QUEUE_CAPACITY（8），而本 face 是在 input.append 到达的同一个同步调用里
 * 把整秒喂进去——切 10 块就是 10 帧同步突发，泵只来得及取走第 1 帧，第 10 帧入队时必挤掉 1 帧（10-13 联调实测：每 unit 丢 100 ms，
 * 74 个平台 unit 内部只剩 66 个、模型听到的音频整体漂移）。单块喂时内部 unit-framer 恰好产出 1 个 unit，与平台 unit 一一对应。
 */
export const O5_UNIT_CHUNKS = 1;
const OUTPUT_RATE = 24_000;

/** 平台一个 unit 的 f32 音频 → 恰好 16000 样本的 pcm16（不足补零、超出截断）。 */
export function unitPcm16Of(audioBase64: string): { pcm16: Uint8Array; samples: number } {
  let pcm16: Uint8Array;
  try {
    pcm16 = float32Base64ToPcm16(audioBase64);
  } catch {
    pcm16 = new Uint8Array(0);
  }
  const samples = pcm16.length / 2;
  if (pcm16.length === UNIT_PCM16_BYTES) return { pcm16, samples };
  const fixed = new Uint8Array(UNIT_PCM16_BYTES);
  fixed.set(pcm16.subarray(0, UNIT_PCM16_BYTES));
  return { pcm16: fixed, samples };
}

/** 顶层 error 帧（真机网关形状：wire-dialect.ts closedFromErrorFrame 注释）。 */
export function o5ErrorFrame(code: string, message: string): WireFrame {
  return { type: 'error', error: { code, type: 'server_error', message } };
}

function formatInputId(seq: number): string {
  return `unit_${String(seq).padStart(3, '0')}`;
}

type Phase = 'queue' | 'init' | 'starting' | 'active' | 'closed';

export class O5V3ServerFace implements RelayFace {
  readonly protocol = 'o5_semantic_v3' as const;
  private phase: Phase = 'queue';
  private core: RelayCore | undefined;
  private sessionId = '';
  private platformUnits = 0;
  private chunkSeq = 0;
  private lastUnitIndex: number | undefined;
  private turnText = '';
  private turnOpen = false;
  private toolsIgnored = 0;
  private readyTimer: NodeJS.Timeout | undefined;
  private readonly loggedOnce = new Set<string>();

  constructor(private readonly deps: FaceDeps) {}

  get holding(): boolean {
    return this.phase === 'starting' || this.phase === 'active';
  }

  open(): void {
    if (this.phase !== 'queue') return;
    this.phase = 'init';
    this.deps.transport.sendControl({ type: 'session.queue_done' });
  }

  onInbound(frame: WireFrame): void {
    if (this.phase === 'closed') return;
    switch (frame.type) {
      case 'session.init':
        this.onInit(frame);
        break;
      case 'input.append':
        this.onInputAppend(frame);
        break;
      case 'input.tool_result':
      case 'input.tool_result.delta':
      case 'input.tool_result.done':
        this.logOnce('tool_result', `平台回填 ${String(frame.type)} tool_call_id=${String(frame.tool_call_id)}：harness 自己执行工具，忽略（同类只记一次）`);
        break;
      case 'session.close':
        this.closeSession('client_close', 'platform_close');
        break;
      default:
        this.logOnce(`unknown:${String(frame.type)}`, `未知帧型 ${String(frame.type)}，忽略（同类只记一次）`);
    }
  }

  stop(reason: string): void {
    if (this.phase === 'closed') return;
    const wasActive = this.phase === 'active' || this.phase === 'starting';
    this.teardown();
    if (wasActive) this.deps.transport.sendControl({ type: 'session.closed', session_id: this.sessionId, reason: 'server_shutdown' });
    this.deps.transport.log(`会话收尾（${reason}）`);
  }

  usage(): Record<string, unknown> {
    return { ...(this.core?.usage() ?? {}), units: this.platformUnits, session_id: this.sessionId, ...this.deps.hostUsage() };
  }

  // ── 上行 ──

  private onInit(frame: WireFrame): void {
    if (this.phase !== 'init') {
      this.fail('session_failed', `session.init 时机错误（当前阶段 ${this.phase}）`);
      return;
    }
    const payload = (frame.payload ?? {}) as Record<string, unknown>;
    const system = (payload.system ?? {}) as Record<string, unknown>;
    const segments = Array.isArray(system.segments) ? (system.segments as Array<Record<string, unknown>>) : [];
    const lastText = [...segments].reverse().find((segment) => segment.kind === 'text' && typeof segment.text === 'string');
    const taskPrompt = typeof lastText?.text === 'string' ? lastText.text.trim() : '';
    const tools = Array.isArray(system.tools) ? system.tools.length : 0;
    this.toolsIgnored = tools;
    const ignored = ['checkpoint_profile_id', 'unit_policy', 'tts_prompt_audio', 'config'].filter((key) => payload[key] !== undefined);
    this.deps.transport.log(
      `session.init：任务提示词 ${taskPrompt === '' ? '无（沿用 interaction.taskPrompt）' : `${taskPrompt.length} 字`}，平台工具 ${tools} 个（不注入）` +
        (ignored.length > 0 ? `，忽略 ${ignored.join(' / ')}（前台配方由 harness 设置决定）` : ''),
    );
    this.phase = 'starting';
    try {
      this.core = this.deps.createCore({ ...(taskPrompt !== '' ? { taskPrompt } : {}) });
      this.core.onEvent((event) => this.onRelayEvent(event));
      this.core.start({ ...(taskPrompt !== '' ? { taskPrompt } : {}) });
    } catch (error) {
      this.fail('session_failed', error instanceof Error ? error.message : String(error));
      return;
    }
    this.readyTimer = setTimeout(() => this.fail('session_failed', `内部语音模型 ${FACE_READY_TIMEOUT_MS / 1000} s 内未就绪`), FACE_READY_TIMEOUT_MS);
    this.readyTimer.unref?.();
  }

  private onInputAppend(frame: WireFrame): void {
    if (this.phase !== 'active' && this.phase !== 'starting') {
      this.logOnce('append_before_init', 'session.created 之前收到 input.append，丢弃');
      return;
    }
    const input = (frame.input ?? {}) as Record<string, unknown>;
    const audio = [input.audio, input.audio_base64, input.audio_data, frame.audio, frame.audio_base64].find((value) => typeof value === 'string') as string | undefined;
    const inputId = typeof input.input_id === 'string' ? input.input_id : typeof frame.input_id === 'string' ? frame.input_id : formatInputId(this.platformUnits + 1);
    const unitIndex = this.platformUnits;
    this.platformUnits += 1;
    const { pcm16, samples } = unitPcm16Of(audio ?? '');
    if (samples !== UNIT_PCM16_BYTES / 2) this.logOnce('unit_size', `unit ${inputId} 样本数 ${samples} ≠ 16000，已${samples < 16000 ? '补零' : '截断'}（同类只记一次）`);
    // 整段一次喂（见 O5_UNIT_CHUNKS 注释）：seq 即平台 unit 序号
    this.core?.feedPcm16(pcm16, this.chunkSeq);
    this.chunkSeq += 1;
    // 收到即 ACK：绝不等内部处理（内部 one-in-flight 由 o5-adapter 自己的 ACK 队列管）
    this.deps.transport.sendControl({ type: 'response.unit.committed', input_id: inputId, unit_index: unitIndex });
  }

  // ── 下行 ──

  private onRelayEvent(event: RelayEvent): void {
    if (this.phase === 'closed') return;
    switch (event.kind) {
      case 'ready':
        this.onReady(event.sessionId);
        break;
      case 'audio':
        this.turnOpen = true;
        this.deps.transport.sendAudio(
          { type: 'response.spoken.delta', unit_index: this.unitIndex(), audio: pcm16ToFloat32Base64(event.pcm16), sample_rate: OUTPUT_RATE },
          event.durationMs,
        );
        break;
      case 'assistant_text':
        this.turnOpen = true;
        this.turnText += event.text;
        this.deps.transport.sendControl({ type: 'response.spoken.delta', unit_index: this.unitIndex(), steps: [{ kind: 'text', text: event.text }] });
        break;
      case 'o5':
        this.onO5Event(event.event);
        break;
      case 'tool_call':
        this.deps.transport.log(`前台工具 ${event.name}（${event.callId}）由 harness 自行执行，不下发 response.tool_call`);
        break;
      case 'user_text':
        this.logOnce('user_text', 'v3 协议没有用户转写事件，丢弃（同类只记一次）');
        break;
      case 'fatal':
        this.fail('session_failed', `${event.code}: ${event.message}`);
        break;
      default:
        break;
    }
  }

  private onReady(coreSessionId: string | undefined): void {
    if (this.phase !== 'starting') return;
    if (this.readyTimer !== undefined) clearTimeout(this.readyTimer);
    this.readyTimer = undefined;
    this.phase = 'active';
    this.sessionId = coreSessionId ?? `sess_${Math.random().toString(16).slice(2, 14)}`;
    const { name, version, profile, mode } = this.deps.harness;
    this.deps.transport.sendControl({ type: 'session.created', session_id: this.sessionId, mode: 'full_duplex', harness: { name, version, profile, mode } });
    if (this.toolsIgnored > 0) {
      this.deps.transport.sendControl({
        type: 'response.warning',
        unit_index: 0,
        code: 'tools_ignored',
        track: 'system',
        reason: 'tools_self',
        message: `平台下发的 ${this.toolsIgnored} 个工具未注入：CPM-o Desktop 使用自己的前台工具面并自行执行工具`,
      });
    }
  }

  private onO5Event(event: Extract<RelayEvent, { kind: 'o5' }>['event']): void {
    const eventUnitIndex = (event as { unit_index?: number }).unit_index;
    if (eventUnitIndex !== undefined) this.lastUnitIndex = eventUnitIndex;
    const unitIndex = this.unitIndex();
    switch (event.type) {
      case 'response.spoken.end':
        if (event.reason === 'turn_eos') {
          this.deps.transport.sendControl({ type: 'response.spoken.end', unit_index: unitIndex, reason: 'turn_eos', full_text: this.turnText });
          this.resetTurn();
        } else if (event.reason === 'listen' && this.turnOpen) {
          this.deps.transport.sendControl({
            type: 'response.warning',
            unit_index: unitIndex,
            code: 'listen_without_spoken_turn_eos',
            track: 'spoken',
            reason: 'listen',
            message: '模型在轮次未结束时改为 listen（让位）',
          });
          this.deps.transport.sendControl({ type: 'response.spoken.end', unit_index: unitIndex, reason: 'listen' });
          this.resetTurn();
        } else {
          this.deps.transport.sendControl({ type: 'response.spoken.end', unit_index: unitIndex, reason: event.reason });
        }
        break;
      case 'response.non_spoken.end':
        this.deps.transport.sendControl({ type: 'response.non_spoken.end', unit_index: unitIndex, reason: event.reason });
        break;
      case 'response.unit.started':
        this.deps.transport.sendControl({ type: 'response.unit.started', input_id: event.input_id ?? null, unit_index: event.unit_index, tool_events: [] });
        break;
      case 'response.think.begin':
      case 'response.think.end':
        this.deps.transport.sendControl({ type: event.type, unit_index: unitIndex });
        break;
      case 'response.think.delta':
        this.deps.transport.sendControl({ type: 'response.think.delta', unit_index: unitIndex, steps: [{ kind: 'text', text: event.delta }] });
        break;
      default:
        break; // spoken.delta 走回路音频 / 转写；unit.committed 由本 face 自己合成
    }
  }

  private unitIndex(): number {
    return this.lastUnitIndex ?? Math.max(0, this.platformUnits - 1);
  }

  private resetTurn(): void {
    this.turnText = '';
    this.turnOpen = false;
  }

  private closeSession(reason: string, endReason: string): void {
    if (this.phase === 'closed') return;
    this.teardown();
    this.deps.transport.sendControl({ type: 'session.closed', session_id: this.sessionId, reason });
    this.deps.onEnd({ reason: endReason, fatal: false, waitPeerCloseMs: FACE_PEER_CLOSE_WAIT_MS });
  }

  private fail(code: string, message: string): void {
    if (this.phase === 'closed') return;
    this.deps.transport.log(`会话失败 ${code}：${message}`);
    this.teardown();
    this.deps.transport.sendControl(o5ErrorFrame(code, message));
    this.deps.onEnd({ reason: `fatal:${code}`, fatal: true, waitPeerCloseMs: 0 });
  }

  private teardown(): void {
    this.phase = 'closed';
    if (this.readyTimer !== undefined) clearTimeout(this.readyTimer);
    this.readyTimer = undefined;
    this.core?.stop();
  }

  private logOnce(key: string, line: string): void {
    if (this.loggedOnce.has(key)) return;
    this.loggedOnce.add(key);
    this.deps.transport.log(line);
  }
}

export function createO5V3ServerFace(deps: FaceDeps): RelayFace {
  return new O5V3ServerFace(deps);
}
