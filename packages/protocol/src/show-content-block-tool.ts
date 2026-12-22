/**
 * 内容块回填提示 + 编号工具。
 *
 * 历史（2026-09-14）：曾有独立前台工具 `show_content_block(block_id)` 专门展示大段内容。
 * 2026-09-16 起**展示入口统一并入 `show_card`**：前台不再记一套 `blk_N` 编号 + 独立函数，
 * 而是在 `show_card` 顶层多填一个 `tool_call_id`（= 产出该块的 delegate_task 调用 id）。
 * 这里因此**只保留两件与展示入口无关的事**：
 *
 * - **回填提示**（`buildContentBlockHint`）：一阶段委派收尾时，把「本任务备好过大段内容」
 *   随结论回填给前台模型——告诉它要展示就再调一次 `show_card` 并填哪个 `tool_call_id`。
 *   小块连正文一并给（模型可直接口述/展示），大块只给元信息、正文不进模型上下文。
 * - **编号格式**（`blk_<n>`）：存储块主键仍是 `blk_N`（登记侧与解析侧共用，防写法漂移）。
 *   展示按 tool_call_id 反查，但库里主键、对账、前端回灌仍认 `blk_N`（"套一层"，不把
 *   tool_call_id 当主键）。
 *
 * 红线：`show_card` 六型 `card` union 一个字不动；本文件不再定义任何前台工具。
 */

/** 存储块编号格式（登记侧与解析侧共用，防两侧写法漂移）。 */
export const CONTENT_BLOCK_ID_PREFIX = 'blk_';

export function formatContentBlockId(seq: number): string {
  return `${CONTENT_BLOCK_ID_PREFIX}${seq}`;
}

export function parseContentBlockSeq(blockId: string): number | null {
  const match = /^blk_(\d+)$/.exec(blockId);
  if (match === null) return null;
  const seq = Number(match[1]);
  return Number.isSafeInteger(seq) && seq > 0 ? seq : null;
}

/** 回填提示单元：一个已备好内容块的元信息（+ 小块可带正文）。 */
export interface ContentBlockHintItem {
  /** 展示类型（代码 / 文件改动 / 长文），给模型一句人话的种类。 */
  kind: 'code' | 'diff' | 'markdown';
  /** 卡片标题。 */
  title: string;
  /** 来源文件（有则给，帮模型判断内容）；无则 null。 */
  filePath?: string | null;
  /** 正文行数。 */
  lineCount: number;
  /**
   * 小块正文：调用方按字节阈值判定——够小才给（模型可直接口述/展示），
   * 够大给 null（只留元信息，正文不进模型上下文）。
   */
  inlineBody: string | null;
}

const CONTENT_BLOCK_KIND_LABEL: Record<ContentBlockHintItem['kind'], string> = {
  code: '代码',
  diff: '文件改动',
  markdown: '长文',
};

/**
 * 回填文本尾部的「已备好内容卡片」提示（无块返回空串）。
 *
 * 与旧版（给 `blk_N` 让前台调 show_content_block）不同：现在告诉前台模型——要展示就
 * 再调一次 `show_card`、把 `tool_call_id` 填成 `toolCallId`（产出该块的 delegate_task
 * 调用 id，不是本次 show_card 自己的 id）。小块（inlineBody 非 null）连正文一并给出，
 * 模型可直接口述或展示；大块只给元信息，禁止把正文念出来。
 *
 * 刻意短：回填整体有 2048B 红线，这句要能塞进任何结论的尾巴。
 */
/** 一条块的人话描述：种类·标题·文件·行数（小块附正文）。 */
function describeHintItem(item: ContentBlockHintItem): string {
  const meta = [CONTENT_BLOCK_KIND_LABEL[item.kind], item.title, item.filePath ?? undefined, `${item.lineCount}行`]
    .filter((seg): seg is string => typeof seg === 'string' && seg !== '')
    .join('·');
  return item.inlineBody === null ? meta : `${meta}｜正文：${item.inlineBody}`;
}

/**
 * 内容卡片已由服务端随结论直接展示时的回填尾注（interaction.contentBlockAutoShow 开着，默认）：
 * 结论里的「详细内容在屏幕上」在用户听到时已经成立——前台只需一句话转述、不念正文、不要再调 show_card 展示它
 * （2026-10-10 反馈：后台结论常说「在屏幕上」但屏幕上什么都没有，前台也从不再调展示工具；与其指望第二次工具调用，不如服务端直接展示）。
 * 小块仍附原文：用户追问细节时模型答得上来。
 */
export function buildContentBlockShownNote(items: readonly ContentBlockHintItem[]): string {
  if (items.length === 0) return '';
  return (
    `[内容卡片已展示在屏幕上：${items.map(describeHintItem).join('；')}。` +
    '用一句话告诉用户详细内容在屏幕上即可，不念正文，不要再调 show_card 展示它]'
  );
}

export function buildContentBlockHint(items: readonly ContentBlockHintItem[], toolCallId: string): string {
  if (items.length === 0) return '';
  const parts = items.map(describeHintItem);
  return (
    `[已备好内容卡片：${parts.join('；')}。需要展示时再调一次 show_card、把 tool_call_id ` +
    `填成 ${toolCallId}（产出它的 delegate_task 调用 id，不是本次 show_card 的 id）；` +
    `已附原文的很短、可直接口述或展示，只给元信息的不要照念内容]`
  );
}
