/**
 * 显式收尾工具 finish（大脑 ReAct 工具面）：后台任务「做完 / 已尽力」时主动交出结构化结论、结束本轮循环，
 * 不再靠「某轮不发任何工具」自然终止——爱唠叨 / 反复调工具的模型据此一步收尾，不会空转到撞轮次上限被判失败。
 *
 * 契约（关键）：finish 的 execute **不自己收尾**，只把结论打包成 BrainToolResult.finish（FinishSentinel）返回。
 * 真正的任务收尾由 index.ts 的工具分发特判该 sentinel 触发（落 done / partial）；见本文件末尾的「接入说明」。
 * 入参非法时**不**产出 sentinel（只回参数错误），ReAct 照常续跑，让模型补齐后重交——绝不因一次坏参数把任务收没了。
 *
 * 授权需求：无。finish 是控制类工具（同 todo / cron 等），不读写外部副作用，不进高风险前缀清单，各权限档位都直接执行。
 */
import { z } from 'zod';
import type { BrainTool, BrainToolResult, FinishSentinel, FinishStatus } from './tools';

/** 便于消费方一处导入 finish 相关符号（sentinel 形状定义在 ./tools，与 BrainToolResult 同处）。 */
export type { FinishSentinel, FinishStatus } from './tools';

/** 工具名（常驻工具，不走 find_tools 按需装载；index.ts 注册与分发特判共用）。 */
export const FINISH_TOOL_NAME = 'finish';

/** finish 入参：conclusion 必填（结论本体）、unfinished 可选（缺口）、status 可选（done/partial，缺省按 unfinished 推导）。 */
const finishArgsSchema = z.object({
  conclusion: z.string().trim().min(1).max(16_000),
  unfinished: z.string().trim().max(4_000).optional(),
  status: z.enum(['done', 'partial']).optional(),
});

/**
 * 推导最终收尾状态：模型显式给了 status 就照它（done 即便带 unfinished 也尊重模型判断）；
 * 没给则按有没有 unfinished 缺口推——有缺口=partial，没有=done。
 */
export function resolveFinishStatus(status: FinishStatus | undefined, unfinished: string | undefined): FinishStatus {
  if (status !== undefined) return status;
  return unfinished !== undefined && unfinished.trim() !== '' ? 'partial' : 'done';
}

/**
 * 把 finish 原始入参解析成 FinishSentinel（纯函数、同步）：execute 与 index.ts 撞顶强制收尾路径共用，
 * 避免在循环里 new 一个工具 + 造 context 去调 execute（execute 本就不读 context）。入参非法返回 undefined。
 */
export function parseFinishSentinel(rawArgs: unknown): FinishSentinel | undefined {
  const parsed = finishArgsSchema.safeParse(rawArgs);
  if (!parsed.success) return undefined;
  const { conclusion, unfinished, status } = parsed.data;
  return {
    conclusion,
    ...(unfinished !== undefined && unfinished !== '' ? { unfinished } : {}),
    status: resolveFinishStatus(status, unfinished),
  };
}

/** finish 结果的 spoken 兜底（index.ts 特判后实际用 sentinel.conclusion；此文案仅在未接入特判时作为普通工具结果回填）。 */
function finishSpoken(sentinel: FinishSentinel): string {
  if (sentinel.status === 'partial') {
    const tail = sentinel.unfinished !== undefined && sentinel.unfinished !== '' ? `（未完成：${sentinel.unfinished}）` : '（部分完成）';
    return `${sentinel.conclusion}${tail}`;
  }
  return sentinel.conclusion;
}

export function createFinishTool(): BrainTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: FINISH_TOOL_NAME,
        description:
          '任务做完、或已尽力（只剩不影响结论的尾巴）时调它交出最终结论、结束本次后台任务——别再空跑额外的轮次反复调工具。' +
          'conclusion 必填：写可直接念给用户的结论本体（不是过程说明）。' +
          '只做到一部分就把缺口写进 unfinished、并把 status 设为 partial；全部做完 status 用 done（缺省按有没有 unfinished 自动判定）。' +
          '缺某个参数或信息不全时，按最合理的默认假设给出结论、并在 conclusion 里注明假设（如「假设指本月」），' +
          '绝不要用提问 / 反问代替结论——拿不准也先给一版结论，别把任务空耗在犹豫上。',
        parameters: {
          type: 'object',
          properties: {
            conclusion: { type: 'string', description: '最终结论本体（可直接口播；信息不全就按默认假设给结论并注明假设）' },
            unfinished: { type: 'string', description: '尚未完成 / 存疑的部分（可选；只做了一部分时写清还差什么）' },
            status: {
              type: 'string',
              enum: ['done', 'partial'],
              description: 'done=已做完；partial=尽力交付、还不完整（缺省：有 unfinished 则 partial，否则 done）',
            },
          },
          required: ['conclusion'],
        },
      },
    },
    availability: () => ({ status: 'ok', detail: '显式收尾：交出最终结论、结束本次后台任务（无需授权）' }),
    async execute(rawArgs): Promise<BrainToolResult> {
      const sentinel = parseFinishSentinel(rawArgs);
      if (sentinel === undefined) {
        // 非法 finish 不收尾：回参数错误，ReAct 续跑让模型补齐后重交（不吞结论、不反问）
        const parsed = finishArgsSchema.safeParse(rawArgs);
        const detail = parsed.success ? '参数不合法' : (parsed.error.issues[0]?.message ?? '参数不合法');
        return { spoken: `[参数错误] finish：${detail}（conclusion 必填，写可直接口播的结论本体）` };
      }
      return { spoken: finishSpoken(sentinel), finish: sentinel };
    },
  };
}
