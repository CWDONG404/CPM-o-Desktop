/**
 * 「说做了没做」守卫（10-09 事故：结论说「已经在浏览器里打开了」，本任务从没调过 open_path；用户连问三遍「没看到打开」）。
 *
 * 结论里出现这些说法、而本任务从没成功调过对应工具时，brain 补一轮让模型要么真去做、要么改口（最多补一次，预算尽了照常收口）。
 * 这里只放纯函数：规则表 + 判定 + 尾注措辞，brain 传入本任务成功调用过的工具名集合。
 */

export interface ClaimedActionGuard {
  /** 结论里的「说做了」措辞。 */
  pattern: RegExp;
  /** 任一成功调用过即算兑现。 */
  tools: readonly string[];
  /** 尾注里的说法。 */
  label: string;
}

/**
 * 「屏幕上有东西」的兑现标记（合成名，不是工具名）：本任务确实登记成了内容卡片——brain 按 task.contentBlocks 补记，
 * 模型主动 publish_content_block 与服务端兜底登记都算、登记失败的不算；这些块在任务收尾时随结论展示在活动流里。
 * 另一种兑现是 show_canvas / update_canvas（画布在活动流里单独成条）。
 * 工具结果自带的卡片（web_search 等）**不算**：它们画在任务过程组里，任务结束 1.5 秒后过程组就收起了，用户看不到。
 */
export const CONTENT_BLOCK_CLAIM_TOKEN = '__content_block__';

/**
 * 「屏幕上有东西」的另一种兑现标记（合成名）：本任务的工具结果真推过上屏卡片（BrainToolResult.screenCard，如 map_search 的
 * 地图 / 路线卡）——它们由交互桥作为独立卡片行推到活动流，不随过程组收起。brain 按 task.screenCardCount 补记。
 */
export const SCREEN_CARD_CLAIM_TOKEN = '__screen_card__';

export const CLAIMED_ACTION_GUARDS: ReadonlyArray<ClaimedActionGuard> = [
  {
    pattern: /(?:浏览器(?:里|中)?(?:打开|开好)|(?:已经?|已在|已)(?:在.{0,12})?(?:打开|开好)(?:了|给你)?)/u,
    tools: ['open_path'],
    label: '打开文件 / 网页（open_path）',
  },
  {
    pattern: /(?:已经?|已)(?:保存|写入|生成了?文件|存为|落盘)/u,
    tools: ['file_write', 'run_agent', 'shell'],
    label: '写文件（file_write / run_agent / shell）',
  },
  {
    // 「代码已经写好了」：写成文件，或写进内容卡片随结论展示，都算兑现（10-10：只认文件时，代码放进内容卡片的结论也被误补一轮）
    pattern: /(?:已经?|已)写好/u,
    tools: ['file_write', 'run_agent', 'shell', CONTENT_BLOCK_CLAIM_TOKEN],
    label: '写好（file_write 写成文件，或 publish_content_block 登记成内容卡片）',
  },
  {
    // 「详细内容 / 列表 / 表格 / 图表在屏幕上」「已展示给你」「卡片里有」（2026-10-10 反馈：本机 10-09～10-10 这么说的 6 条结论里
    // 4 条既没登记内容卡片也没开画布）。「请在屏幕上确认 / 点选」是在指引用户操作，不算宣称展示。
    pattern: /(?:[在到放]屏幕上(?!.{0,3}(?:确认|点|选|授权|批准|同意))|屏幕上(?:有|看|可以|已)|已(?:经)?(?:展示|显示)(?:在|给|出)|卡片(?:里|上|中)(?:有|是|已))/u,
    tools: [CONTENT_BLOCK_CLAIM_TOKEN, SCREEN_CARD_CLAIM_TOKEN, 'show_canvas', 'update_canvas'],
    label: '把详细内容放到屏幕上（publish_content_block 登记成内容卡片，或 show_canvas 画图表；地图 / 路线用 map_search 会直接上屏）',
  },
];

export const CLAIMED_ACTION_NUDGE_PREFIX = '【系统】你的结论说';

/**
 * 结论里「说做了」却没做的事。命中返回补轮尾注；全部兑现（或结论没宣称任何动作）回 undefined。
 * @param conclusion 去掉【回复:id】标记后的结论正文
 * @param done 本任务成功调用过（结果不是 [工具失败] 等错误前缀）的工具名
 */
export function unmetClaimedActions(conclusion: string, done: ReadonlySet<string>): string | undefined {
  const missing = CLAIMED_ACTION_GUARDS.filter((guard) => guard.pattern.test(conclusion) && !guard.tools.some((tool) => done.has(tool)));
  if (missing.length === 0) return undefined;
  return (
    `${CLAIMED_ACTION_NUDGE_PREFIX}已经${missing.map((guard) => guard.label).join('、')}，但本任务里没有成功调用过对应工具。` +
    '现在就去做（调用工具），或者改口如实说明还没做、下一步怎么做；结论里只能写真正做过的事。'
  );
}
