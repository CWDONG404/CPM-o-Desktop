/**
 * AgentBus 机器人式消息（小脑与大脑之间没有函数调用，只有消息）。
 */
import { z } from 'zod';
import { BUS_DEFAULT_MAX_HOP } from './constants';

/** 消息优先级：数值越大越优先。 */
export const BUS_PRIORITY = {
  LOW: 0,
  NORMAL: 1,
  HIGH: 2,
  URGENT: 3,
} as const;
export type BusPriority = (typeof BUS_PRIORITY)[keyof typeof BUS_PRIORITY];

export const busMessageSchema = z.object({
  id: z.string().min(1),
  topic: z.string().min(1),
  /** 优先级门槛仲裁用。 */
  priority: z.number().int().min(0),
  /** IM 红点式一句话摘要 —— 必须短（小脑预算有限，RFC 明确风险）。 */
  summary: z.string().min(1),
  /** 大 body 存库，总线上只递引用。 */
  body_ref: z.string().optional(),
  /** 发送方：cerebellum(小脑)/brain(大脑)/sub-agent/center/ui。 */
  source: z.string().min(1),
  /** 会话 ID + 会话副本 ID（fork 派生如 A11110-2 → A1110-2）。 */
  session_id: z.string().optional(),
  session_copy_id: z.string().optional(),
  /** 防回环（借鉴 MOSS）：hop >= max_hop 即丢弃。 */
  max_hop: z.number().int().positive().default(BUS_DEFAULT_MAX_HOP),
  hop: z.number().int().nonnegative().default(0),
  created_at: z.number().int().nonnegative(),
});
export type BusMessage = z.infer<typeof busMessageSchema>;

export type BusMessageInput = z.input<typeof busMessageSchema>;
