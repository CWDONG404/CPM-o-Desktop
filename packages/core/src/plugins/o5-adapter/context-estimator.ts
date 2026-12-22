import type { O5ServerEvent, ToolDefinition } from '@cpmo/protocol';
import { byteTokenCount, type TextTokenCounter, type TokenCountInput } from './token-counter';
import { contextCount, createdContextLimits, mergeContextLimits, record, validatedContextUsage, type ContextLimits } from './context-limits';

export interface ContextUsage {
  tokens: number;
  source: 'server' | 'local-estimate';
  textCounting: 'sdk' | 'utf8-bytes';
  initialTokens: number;
  /** Last actual occupancy; tokens adds only the estimated growth after this report. */
  reportedTokens?: number;
  contextTokens?: number;
  /** Actual wall-clock growth averaged over the trailing RATE_WINDOW_MS (needs RATE_MIN_SPAN_MS of reports). */
  tokensPerSecond?: number;
}

function object(value: unknown): Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {};
}

export function reportedContextTokens(metrics: unknown): number | undefined {
  for (const key of ['kv_cache_length', 'context_tokens']) {
    const n = object(metrics)[key];
    if (Number.isSafeInteger(n) && n >= 0) return n;
  }
  return undefined;
}

/**
 * A one-off burst (tool result, typed text) must not pin the growth rate for the rest of the
 * connection: a pinned peak collapses the adaptive trigger to zero and rotates on every tool call.
 */
const RATE_WINDOW_MS = 30_000;
const RATE_MIN_SPAN_MS = 2_000;

export function reportedContextUsage(frame: unknown): number | undefined {
  const raw = record(frame);
  return validatedContextUsage(raw.context_usage).llm_position ?? reportedContextTokens(raw.metrics);
}

/** SDK text counts plus explicit media/control estimates, never a claim about actual KV length. */
export class LocalContextEstimator {
  private total = 0;
  private initial = 0;
  private initialized = false;
  private pending = 0;
  private pendingTextBytes = 0;
  private fallback = false;
  private sequence: Promise<void> = Promise.resolve();
  private server?: { tokens: number; baseline: number; through: number; pendingGrowth: number };
  private enqueued = 0;
  private createdTokens?: number;
  private limitsValue: ContextLimits = {};
  private reportUnitIndex = -1;
  private readonly rateSamples: Array<{ tokens: number; at: number }> = [];
  private rate?: number;
  private spokenSeconds = 0;
  private spokenText = false;
  private toolStreams = new Set<string>();
  private unitIndex = -1;

  constructor(private readonly counter: TextTokenCounter, private changed: () => void,
    private readonly now: () => number = () => performance.now(), private readonly estimateEnabled = true) {}
  onChange(changed: () => void): void { this.changed = changed; }
  async settle(): Promise<void> { await this.sequence; }

  get limits(): ContextLimits { return { ...this.limitsValue }; }

  setLimits(limits: ContextLimits): void {
    this.limitsValue = mergeContextLimits(this.limitsValue, limits);
    this.changed();
  }

  created(raw: unknown): void {
    const tokens = reportedContextUsage(raw);
    // Duplicate created frames must not rewrite the initial base or reset live accounting.
    if (this.createdTokens === undefined && tokens !== undefined) this.createdTokens = tokens;
    this.report(tokens);
    this.setLimits(createdContextLimits(raw));
  }

  private report(tokens: number | undefined, unitIndex?: number): void {
    if (tokens === undefined || (unitIndex !== undefined && unitIndex <= this.reportUnitIndex) ||
        (this.server && tokens <= this.server.tokens)) return;
    if (unitIndex !== undefined) this.reportUnitIndex = unitIndex;
    const at = this.now();
    if (Number.isFinite(at)) {
      const samples = this.rateSamples;
      samples.push({ tokens, at });
      // Keep the newest sample at or before the window start so the average spans the whole window.
      while (samples.length > 2 && samples[1]!.at <= at - RATE_WINDOW_MS) samples.shift();
      const first = samples[0]!;
      if (at - first.at >= RATE_MIN_SPAN_MS) {
        const rate = (tokens - first.tokens) * 1000 / (at - first.at);
        if (Number.isFinite(rate) && rate >= 0) this.rate = rate;
      }
    }
    // Apply actual occupancy immediately. Pending SDK work preceding this report belongs
    // to its baseline; only later work contributes an explicit conservative byte fallback.
    this.server = { tokens, baseline: this.total, through: this.enqueued, pendingGrowth: 0 };
  }

  get usage(): ContextUsage | undefined {
    // Limits alone cannot turn pending init bytes into apparent body growth.
    if ((!this.initialized || this.pending) && !this.server) return undefined;
    const delta = this.server ? Math.max(0, this.total - this.server.baseline + this.server.pendingGrowth) : this.total;
    return { tokens: (this.server?.tokens ?? 0) + Math.ceil(delta * 1.1),
      source: this.server && delta === 0 ? 'server' : 'local-estimate',
      textCounting: this.fallback || this.pending ? 'utf8-bytes' : 'sdk',
      initialTokens: this.createdTokens ?? Math.ceil(this.initial * 1.1),
      ...(this.server ? { reportedTokens: this.server.tokens } : {}),
      ...(this.limitsValue.contextTokens !== undefined ? { contextTokens: this.limitsValue.contextTokens } : {}),
      ...(this.rate !== undefined ? { tokensPerSecond: this.rate } : {}) };
  }

  private add(tokens: number, input?: TokenCountInput, initial = false): void {
    let queuedInput = input;
    const bytes = input ? byteTokenCount(input).tokens : 0;
    const overloaded = this.pendingTextBytes + bytes > 1024 * 1024;
    if (overloaded) {
      tokens += bytes;
      queuedInput = undefined;
    } else this.pendingTextBytes += bytes;
    const id = ++this.enqueued;
    const provisional = tokens + (queuedInput ? bytes : 0);
    if (this.server) this.server.pendingGrowth += provisional;
    this.pending++;
    this.sequence = this.sequence.then(async () => {
      let count = { tokens: 0, method: 'sdk' as 'sdk' | 'utf8-bytes' };
      if (queuedInput) {
        try { count = await this.counter.count(queuedInput); }
        catch { count = byteTokenCount(queuedInput); }
      }
      this.fallback ||= overloaded || count.method === 'utf8-bytes';
      const added = tokens + count.tokens;
      this.total += added;
      if (this.server) {
        if (id <= this.server.through) this.server.baseline += added;
        else this.server.pendingGrowth -= provisional;
      }
      if (initial) { this.initial = this.total; this.initialized = true; }
    }).finally(() => {
      if (!overloaded) this.pendingTextBytes -= bytes;
      this.pending--;
      this.changed();
    });
  }

  /**
   * Observe encoded input only after ws.send, excluding dropped units and unsupported messages.
   * 认 v3 与 v4 两套 wire 形：v4 的 input.audio_base64、input.standalone_event.content、tool_result.content 字符串；
   * init 带 system_prompt 时（realtime-plain / v4 fc_duplex=false 垫片）服务端只读它、忽略 system 段，只数它一份。
   */
  input(payload: unknown): void {
    if (!this.estimateEnabled) return;
    const frame = object(payload);
    const body = object(frame.payload ?? frame);
    if (frame.type === 'session.init') {
      const system = object(body.system);
      const segments = Array.isArray(system.segments) ? system.segments : [];
      const promptOnly = typeof body.system_prompt === 'string';
      const texts = ['system\n', ...(promptOnly ? [] : segments.filter((s: any) => s.kind === 'text').map((s: any) => String(s.text)))];
      if (promptOnly) texts.push(body.system_prompt);
      // Remote reference audio length is unavailable; reserve a declared estimate rather than zero.
      const reference = segments.filter((s: any) => s.kind === 'audio').length * 256;
      this.add(2 + reference, { texts, tools: Array.isArray(system.tools) ? system.tools as ToolDefinition[] : [] }, true);
    } else if (frame.type === 'input.append') {
      const input = object(frame.input);
      const audio = typeof input.audio === 'string' ? input.audio : input.audio_base64;
      const seconds = typeof audio === 'string' ? Buffer.byteLength(audio, 'base64') / (16000 * 4) : 0;
      const frames = Array.isArray(input.video_frames) ? input.video_frames.length : 0;
      // SDK user_audio: 10 placeholders/sec + wrappers; user_video: 64/frame + wrappers.
      this.add(8 + Math.ceil(seconds * 10) + (seconds ? 2 : 0) + (frames ? 2 + frames * 66 : 0));
    } else if (frame.type === 'input.tool_result' || frame.type === 'input.tool_result.delta') {
      const texts = typeof frame.delta === 'string' ? [frame.delta] :
        typeof frame.content === 'string' ? [frame.content] :
        Array.isArray(frame.content) ? frame.content.filter((s: any) => s.type === 'text' || s.kind === 'text').map((s: any) => String(s.text)) :
          typeof frame.result === 'string' ? [frame.result] : [];
      this.add(frame.type.endsWith('.delta') ? 0 : 6, { texts });
    } else if (frame.type === 'input.tool_result.done') this.add(6);
    else if (frame.type === 'input.standalone') this.add(4, { texts: [String(frame.text ?? '')] });
    else if (frame.type === 'input.standalone_event') this.add(4, { texts: [String(frame.content ?? '')] });
    else if (frame.type === 'input.tool_definition') this.add(4, { texts: [JSON.stringify(frame.tool ?? {})] });
  }

  /** Outputs are already normalized by the wire codec, so text/steps are not counted twice. */
  output(event: O5ServerEvent): void {
    if (!this.estimateEnabled) {
      this.report(reportedContextUsage(event), event.type === 'response.unit.committed' ? contextCount(event.unit_index) : undefined);
      if (event.type === 'response.unit.committed') this.setLimits(createdContextLimits(event));
      else this.changed();
      return;
    }
    if (event.type === 'response.spoken.delta') {
      if (event.text) { this.spokenText = true; this.add(0, { texts: [event.text] }); }
      if (event.audio) this.spokenSeconds += Buffer.byteLength(event.audio, 'base64') / (24000 * 4);
    } else if (event.type === 'response.think.delta') this.add(0, { texts: [event.delta] });
    else if (event.type === 'response.think.begin' || event.type === 'response.think.end') this.add(1);
    else if (event.type === 'response.tool_call.delta') {
      this.toolStreams.add(event.tool_call_id);
      this.add(0, { texts: [event.args_delta] });
    } else if (event.type === 'response.tool_call.done') {
      const streamed = this.toolStreams.delete(event.tool_call_id);
      this.add(2, streamed ? undefined : { texts: [event.name, event.args_raw] });
    } else if (event.type === 'response.tool_call.aborted') this.toolStreams.delete(event.tool_call_id);
    const boundary = event.type === 'response.unit.committed' || (event.type === 'response.context.usage' && event.boundary);
    if (boundary) {
      const index = 'unit_index' in event ? event.unit_index : undefined;
      if (index === undefined || index > this.unitIndex) {
        if (index !== undefined) this.unitIndex = index;
        // Audio-only spoken output hides its text tokens; unit wrappers were counted at ingress.
        this.add(this.spokenText ? 2 : Math.ceil(this.spokenSeconds * 10));
        this.spokenSeconds = 0;
        this.spokenText = false;
      }
    }
    const index = event.type === 'response.unit.committed' ? contextCount(event.unit_index) : undefined;
    this.report(reportedContextUsage(event), index);
    if (event.type === 'response.unit.committed') this.setLimits(createdContextLimits(event));
    else this.changed();
  }
}
