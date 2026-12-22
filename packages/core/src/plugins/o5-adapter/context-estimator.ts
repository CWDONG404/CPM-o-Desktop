import type { O5ServerEvent, ToolDefinition } from '@cpmo/protocol';
import { contextCount, createdContextLimits, mergeContextLimits, record, validatedContextUsage, type ContextLimits } from './context-limits';
  /** Last actual occupancy; tokens adds only the estimated growth after this report. */
  reportedTokens?: number;
  contextTokens?: number;
  /** Actual wall-clock growth averaged over the trailing RATE_WINDOW_MS (needs RATE_MIN_SPAN_MS of reports). */
  tokensPerSecond?: number;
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

  private server?: { tokens: number; baseline: number; through: number; pendingGrowth: number };
  private enqueued = 0;
  private createdTokens?: number;
  private limitsValue: ContextLimits = {};
  private reportUnitIndex = -1;
  private readonly rateSamples: Array<{ tokens: number; at: number }> = [];
  private rate?: number;
  constructor(private readonly counter: TextTokenCounter, private changed: () => void,
    private readonly now: () => number = () => performance.now(), private readonly estimateEnabled = true) {}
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

    // Limits alone cannot turn pending init bytes into apparent body growth.
    if ((!this.initialized || this.pending) && !this.server) return undefined;
    const delta = this.server ? Math.max(0, this.total - this.server.baseline + this.server.pendingGrowth) : this.total;
      textCounting: this.fallback || this.pending ? 'utf8-bytes' : 'sdk',
      initialTokens: this.createdTokens ?? Math.ceil(this.initial * 1.1),
      ...(this.server ? { reportedTokens: this.server.tokens } : {}),
      ...(this.limitsValue.contextTokens !== undefined ? { contextTokens: this.limitsValue.contextTokens } : {}),
      ...(this.rate !== undefined ? { tokensPerSecond: this.rate } : {}) };
    const id = ++this.enqueued;
    const provisional = tokens + (queuedInput ? bytes : 0);
    if (this.server) this.server.pendingGrowth += provisional;
      const added = tokens + count.tokens;
      this.total += added;
      if (this.server) {
        if (id <= this.server.through) this.server.baseline += added;
        else this.server.pendingGrowth -= provisional;
      }
  /**
   * Observe encoded input only after ws.send, excluding dropped units and unsupported messages.
   * 认 v3 与 v4 两套 wire 形：v4 的 input.audio_base64、input.standalone_event.content、tool_result.content 字符串；
   * init 带 system_prompt 时（realtime-plain / v4 fc_duplex=false 垫片）服务端只读它、忽略 system 段，只数它一份。
   */
    if (!this.estimateEnabled) return;
      const promptOnly = typeof body.system_prompt === 'string';
      const texts = ['system\n', ...(promptOnly ? [] : segments.filter((s: any) => s.kind === 'text').map((s: any) => String(s.text)))];
      if (promptOnly) texts.push(body.system_prompt);
      const audio = typeof input.audio === 'string' ? input.audio : input.audio_base64;
    if (!this.estimateEnabled) {
      this.report(reportedContextUsage(event), event.type === 'response.unit.committed' ? contextCount(event.unit_index) : undefined);
      if (event.type === 'response.unit.committed') this.setLimits(createdContextLimits(event));
      else this.changed();
      return;
    }
    const index = event.type === 'response.unit.committed' ? contextCount(event.unit_index) : undefined;
    this.report(reportedContextUsage(event), index);
    if (event.type === 'response.unit.committed') this.setLimits(createdContextLimits(event));
    else this.changed();
