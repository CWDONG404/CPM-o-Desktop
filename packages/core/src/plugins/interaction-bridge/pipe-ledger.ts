/**
 * 前台工具调用管道台账（打断中止线）——每个 O5 tool_call_id 恰好闭合一次（architecture §14.9）。
 *
 * 覆盖**全部**前台工具调用（delegate_task / web_search / calculate / show_card / card_event /
 * get_current_time / get_client_location / 动态工具），每会话（每个 CoreInteractionDuplex）一本：
 *
 *   open（handleToolCall 检出） → closed{ result | ignore | cancel_notice | aborted | session_gone }
 *
 * - 回填前必须 claim：只有 open 的调用能回填且只能一次；已闭合 / 已被模型放弃 / 会话已结束 / 从未下发的 id
 *   一律拒绝，调用方丢弃并记 bridge.backfill_dropped（也是红线 §14.8「不捏造 tool_call_id」的最后一道闸）；
 * - 模型放弃（response.tool_call.aborted）：open → closed(aborted)，并中断该调用的前台工具（取消闸）；
 *   放弃先于检出到达（参数流没闭合）时登记墓碑——之后迟到的 done 也不执行；
 * - 会话结束：全部 open → closed(session_gone)，在途前台工具一并中断。
 *
 * 纯内存、同步、不抛错：台账失效最多是「多丢一次迟到回填」，绝不反噬音频时钟。
 */

/**
 * 闭合方式：结论 / 无事实的【忽略】/ 取消（停止）说明 / 模型放弃（不回填）/ 会话已结束（不回填）/
 * 会话已切换到新一代连接（rotated：上一代连接上的开放调用，结论此后只补日志，绝不回填给新连接——新连接没下发过这个 id）。
 */
export type PipeCloseKind = 'result' | 'ignore' | 'cancel_notice' | 'aborted' | 'session_gone' | 'rotated';

/** 回填被丢弃的原因（bridge.backfill_dropped 的 reason）。 */
export type BackfillDropReason = 'closed' | 'aborted' | 'session_gone' | 'rotated' | 'unknown';

/** closeAll 的闭合方式：会话结束 / 会话切换（关上一代连接）。 */
export type PipeCloseAllKind = Extract<PipeCloseKind, 'session_gone' | 'rotated'>;

export interface PipeEntry {
  toolCallId: string;
  /** 工具名（放弃先于检出时可能未知，记空串）。 */
  name: string;
  openedAt: number;
  state: 'open' | 'closed';
  closedAs?: PipeCloseKind;
  closedAt?: number;
  /** 前台直调工具的取消闸（懒建；delegate_task 由后台任务自己的闸管）。 */
  controller?: AbortController;
}

export type PipeClaim = { ok: true; entry: PipeEntry } | { ok: false; reason: BackfillDropReason };

/** 已闭合条目保留上限（超出按最早闭合淘汰；开放条目永不淘汰）。 */
const CLOSED_ENTRIES_MAX = 2_048;

export class PipeLedger {
  private readonly entries = new Map<string, PipeEntry>();
  /** 本会话被丢弃的回填次数（诊断用）。 */
  droppedCount = 0;

  /** 检出调用：新 id 开管道返回 true；已知 id（重复下发的 done / 放弃墓碑）返回 false——不再执行。 */
  open(toolCallId: string, name: string, now = Date.now()): boolean {
    if (this.entries.has(toolCallId)) return false;
    this.entries.set(toolCallId, { toolCallId, name, openedAt: now, state: 'open' });
    return true;
  }

  get(toolCallId: string): PipeEntry | undefined {
    return this.entries.get(toolCallId);
  }

  isOpen(toolCallId: string): boolean {
    return this.entries.get(toolCallId)?.state === 'open';
  }

  /** 前台直调工具的取消信号（调用仍开放时懒建；已闭合/未知返回已触发的信号——工具不应再跑）。 */
  signalFor(toolCallId: string): AbortSignal {
    const entry = this.entries.get(toolCallId);
    if (entry === undefined || entry.state !== 'open') return AbortSignal.abort(new Error('调用已闭合'));
    entry.controller ??= new AbortController();
    return entry.controller.signal;
  }

  /** 回填前认领：open → closed(kind)；其余拒绝并给出原因（调用方据此丢弃 + 记账）。 */
  claim(toolCallId: string, kind: PipeCloseKind, now = Date.now()): PipeClaim {
    const entry = this.entries.get(toolCallId);
    if (entry === undefined) return this.drop('unknown');
    if (entry.state !== 'open') {
      return this.drop(
        entry.closedAs === 'aborted' || entry.closedAs === 'session_gone' || entry.closedAs === 'rotated' ? entry.closedAs : 'closed',
      );
    }
    this.close(entry, kind, now);
    return { ok: true, entry };
  }

  /**
   * 模型放弃该调用：open → closed(aborted) 并中断其前台工具；未知 id 登记墓碑（迟到的 done 不再执行）。
   * 返回放弃前的状态：open=正在执行（取消请求）/ closed=已闭合（迟到的放弃，无事可做）/ unknown=参数流未闭合。
   */
  abort(toolCallId: string, name = '', now = Date.now()): { previous: 'open' | 'closed' | 'unknown'; entry: PipeEntry } {
    const existing = this.entries.get(toolCallId);
    if (existing === undefined) {
      const entry: PipeEntry = { toolCallId, name, openedAt: now, state: 'closed', closedAs: 'aborted', closedAt: now };
      this.entries.set(toolCallId, entry);
      this.prune();
      return { previous: 'unknown', entry };
    }
    if (existing.state !== 'open') return { previous: 'closed', entry: existing };
    this.close(existing, 'aborted', now);
    return { previous: 'open', entry: existing };
  }

  /**
   * 会话结束（session_gone）/ 会话切换关上一代连接（rotated）：全部开放调用闭合（中断在途前台直调工具；
   * 委派调用的后台任务由调用方决定取不取消），返回被闭合的条目。
   */
  closeAll(now = Date.now(), kind: PipeCloseAllKind = 'session_gone'): PipeEntry[] {
    const closed: PipeEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.state !== 'open') continue;
      this.close(entry, kind, now);
      closed.push(entry);
    }
    return closed;
  }

  /** 仍开放的调用 id（检出先后顺序）。 */
  openIds(): string[] {
    return [...this.entries.values()].filter((entry) => entry.state === 'open').map((entry) => entry.toolCallId);
  }

  private close(entry: PipeEntry, kind: PipeCloseKind, now: number): void {
    entry.state = 'closed';
    entry.closedAs = kind;
    entry.closedAt = now;
    // 结论已回填的调用不必再中断；放弃 / 会话结束 / 会话切换才打断在途前台工具（结果已无处可回）
    if (kind === 'aborted' || kind === 'session_gone' || kind === 'rotated') {
      entry.controller?.abort(
        new Error(kind === 'aborted' ? '模型放弃了该调用' : kind === 'rotated' ? '会话已切换到新一代连接' : '会话已结束'),
      );
    }
    this.prune();
  }

  private drop(reason: BackfillDropReason): PipeClaim {
    this.droppedCount += 1;
    return { ok: false, reason };
  }

  private prune(): void {
    if (this.entries.size <= CLOSED_ENTRIES_MAX) return;
    for (const [id, entry] of this.entries) {
      if (this.entries.size <= CLOSED_ENTRIES_MAX) break;
      if (entry.state === 'closed') this.entries.delete(id);
    }
  }
}
