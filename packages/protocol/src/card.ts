/**
 *
 */
import { z } from 'zod';

export const CARD_TONES = ['neutral', 'info', 'success', 'warning', 'danger', 'brand'] as const;
export type CardTone = (typeof CARD_TONES)[number];


}

}

}

export interface ListCard {
  type: 'list';
}

}

}

export interface WeatherCard {
  type: 'weather';
  condition: WeatherCondition;
}

}
}


  .object({
    rows: z
      .array(
      )
  })

  const parsed = safeCardSchema.safeParse(raw);
}

/**
 * `show_card` 顶层入参：两条互斥通路，恰好一条生效。
 *
 * - `{ kind: 'card' }`：模型自产六型卡片（原有唯一形态，行为一字不动）。
 * - `{ kind: 'block' }`：展示后台已备好的内容卡片——`toolCallId` 填的是**产出该块的
 *   delegate_task 那次调用的 tool_call_id**（不是本次 show_card 自己的 id）；
 *   CPM-o Desktop 据此 `listByToolCall` 反查库里已存的块并展示，正文不进模型参数。
 *
 * 顶层字段与六型 `card` union 相互独立：card 的 schema 完全不动，只在其外并列
 * 一个可空的 `tool_call_id`（照 feedback 卡「emoji/animation 恰好一个非 null」的
 * 互斥写法），strict / additionalProperties:false 均无需破坏。
 */
export type ShowCardArguments = { kind: 'card'; card: CardSpec } | { kind: 'block'; toolCallId: string };

  // 只允许 card / tool_call_id 两个键，多余键一律拒绝（等价 additionalProperties:false）。
  for (const key of Object.keys(record)) {
    if (key !== 'card' && key !== 'tool_call_id') return null;
  }
  const rawRef = record.tool_call_id;
  const hasCard = record.card !== undefined && record.card !== null;
  const hasRef = typeof rawRef === 'string' && rawRef.trim() !== '';
  // 恰好一条通路生效：既非「只给 card」也非「只给 tool_call_id」时拒绝（两者都给/都空都算非法）。
  if (hasCard === hasRef) return null;
  if (hasRef) return { kind: 'block', toolCallId: (rawRef as string).trim() };
  return card === null ? null : { kind: 'card', card };

