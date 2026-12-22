/**
 * 指令模式模型的对话历史：每一轮规划 = 用户消息（截图 / 屏幕 / 指令）+ 模型的 act 调用 + 执行结果，按顺序追加。
 *
 * - 只追加、不改写：下一次请求的前面部分和上一次逐字节相同，模型那边的前缀缓存（含截图）整段命中；
 * - 屏幕和上一轮一样（同一帧、元素也没变）时，用户消息只写「同上一轮」，不再重发截图；
 * - 超过 maxTurns 轮（或截图太多）一次性砍到后一半，第一轮换回完整内容（带图）——砍的那次缓存断一次，之后又连续命中；
 * - 闲置超过 idleResetMs 清空（隔太久的上下文多半没用了）。
 */
import type { CuaPlanMessage, CuaUserContent } from './planner';
import type { CuaHelperObserveResult } from './types';

export interface CuaTurn {
  /** 实际发给模型的用户消息（之后原样重发）。 */
  user: CuaUserContent;
  /** 同一轮的完整内容（带图、完整元素）：裁剪后成为第一轮时换上。 */
  full: CuaUserContent;
  /** 这一轮的屏幕（判断下一轮屏幕是否「同上」）。 */
  screen?: CuaHelperObserveResult;
  /** 本轮内模型与工具的往来消息（assistant tool_calls / tool 结果 / 最终文字），按顺序重放。 */
  messages?: CuaPlanMessage[];
  /** 模型直接回的文字（没调工具时）。 */
  text?: string;
  /** 执行结果摘要（日志 / 兜底）。 */
  result: string;
}

const DEFAULT_IDLE_RESET_MS = 5 * 60_000;
/** 历史里最多留几张截图（每张约 650 tokens）。 */
const MAX_IMAGES = 4;

export function countImages(content: CuaUserContent): number {
  return content.filter((part) => part.type === 'image_url').length;
}

export class CuaConversation {
  private turns: CuaTurn[] = [];
  private lastAt = 0;

  constructor(private readonly options: { maxTurns: () => number; idleResetMs?: number; now?: () => number }) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /** 当前历史（闲置过久先清空；maxTurns=0 = 不带历史）。 */
  current(): readonly CuaTurn[] {
    if (this.options.maxTurns() <= 0) return [];
    if (this.turns.length > 0 && this.now() - this.lastAt > (this.options.idleResetMs ?? DEFAULT_IDLE_RESET_MS)) this.turns = [];
    return this.turns.slice();
  }

  /** 最后一轮的屏幕（判断开口时屏幕有没有变）。 */
  lastScreen(): CuaHelperObserveResult | undefined {
    return this.current().at(-1)?.screen;
  }

  commit(turns: readonly CuaTurn[]): void {
    if (this.options.maxTurns() <= 0 || turns.length === 0) return;
    this.current(); // 顺带做闲置清理
    this.turns.push(...turns);
    this.lastAt = this.now();
    this.trim();
  }

  clear(): void {
    this.turns = [];
  }

  private trim(): void {
    const max = Math.max(1, this.options.maxTurns());
    const images = this.turns.reduce((sum, turn) => sum + countImages(turn.user), 0);
    if (this.turns.length <= max && images <= MAX_IMAGES) return;
    let kept = this.turns.slice(-Math.max(1, Math.ceil(max / 2)));
    // 截图仍太多就继续从前面砍（第一轮会换成带图的完整内容，所以按 full 算）
    const keptImages = (list: CuaTurn[]): number =>
      list.reduce((sum, turn, index) => sum + countImages(index === 0 ? turn.full : turn.user), 0);
    while (kept.length > 1 && keptImages(kept) > MAX_IMAGES / 2) kept = kept.slice(1);
    const [first, ...rest] = kept;
    this.turns = first === undefined ? [] : [{ ...first, user: first.full }, ...rest];
  }
}
