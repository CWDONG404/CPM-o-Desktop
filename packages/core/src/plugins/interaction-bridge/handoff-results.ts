/** Logical-session result ownership. A socket send is not a consumption acknowledgement. */
export interface HandoffResult { id: string; callId: string; text: string; sequence: number; consumed: boolean; sentGeneration?: number }
export class HandoffResults {
  private sequence = 0;
  private readonly results = new Map<string, HandoffResult>();
  get watermark(): number { return this.sequence; }
  /** Retain pre-snapshot sends that A may only acknowledge during warmup. */
  get snapshotWatermark(): number {
    for (const result of this.results.values()) if (!result.consumed) return result.sequence - 1;
    return this.sequence;
  }
  add(callId: string, text: string): HandoffResult {
    const previous = this.results.get(callId);
    if (previous) return previous;
    const sequence = ++this.sequence;
    const result: HandoffResult = { id: `result_${sequence}`, callId, text, sequence, consumed: false };
    this.results.set(callId, result);
    return result;
  }
  consumeCall(callId: string): void { const result = this.results.get(callId); if (result) result.consumed = true; }
  consumeEvent(id: string): void { for (const result of this.results.values()) if (result.id === id) result.consumed = true; }
  carry(watermark: number): HandoffResult[] { return [...this.results.values()].filter((result) => !result.consumed || result.sequence > watermark); }
  pending(generation: number): HandoffResult[] {
    return [...this.results.values()].filter((result) => !result.consumed && result.sentGeneration !== generation);
  }
  prune(watermark: number): void {
    for (const [id, result] of this.results) if (result.consumed && result.sequence <= watermark) this.results.delete(id);
  }
}
