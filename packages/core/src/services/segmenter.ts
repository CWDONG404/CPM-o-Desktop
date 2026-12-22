/**
 * 中文预分词 service（@node-rs/jieba，FTS5 混合检索的分词层）。
 *
 * unicode61 tokenizer 会把连续汉字并成单 token，中文短语查询因此命不中——
 * 写入侧把 L2 文本预分词（空格连接）后入 FTS5，查询侧把 query 切成
 * FTS5 MATCH 表达式（词间 AND 保精度，复合词内子词 AND-组 OR 整词保召回）。
 *
 * 降级纪律（与 search 插件向量路一致）：jieba 原生绑定惰性加载，
 * 失败即整体降级——写入侧透传原文、查询侧透传清洗后的 query，
 * 分词层绝不让写入/检索路径抛错。
 */

interface JiebaLike {
  cut(text: string, hmm?: boolean): string[];
  cutForSearch(text: string, hmm?: boolean): string[];
}

type JiebaLoader = () => JiebaLike | null;

/** 含字母/数字/汉字才算有效检索词（纯标点/空白丢弃，避免生成 FTS5 空 phrase）。 */
const MEANINGFUL_TOKEN = /[\p{L}\p{N}]/u;

function defaultLoader(): JiebaLike | null {
  try {
    // 惰性 require：原生 .node 绑定加载失败时整体降级（顶层 import 会让整个模块炸掉）
    const { Jieba } = require('@node-rs/jieba') as { Jieba: { withDict(dict: Uint8Array): JiebaLike } };
    const { dict } = require('@node-rs/jieba/dict') as { dict: Uint8Array };
    return Jieba.withDict(dict);
  } catch {
    return null;
  }
}

let loader: JiebaLoader = defaultLoader;
/** undefined = 未尝试；null = 加载失败（降级透传）。 */
let jieba: JiebaLike | null | undefined;

function instance(): JiebaLike | null {
  if (jieba === undefined) jieba = loader();
  return jieba;
}

/** jieba 是否可用（health/管理界面展示；测试断言当前走哪条路）。 */
export function segmenterActive(): boolean {
  return instance() !== null;
}

/** 写入侧：L2 文本入 FTS5 前预分词（空格连接）；jieba 不可用时透传原文。 */
export function segmentText(text: string): string {
  const jb = instance();
  if (!jb) return text;
  try {
    return jb
      .cut(text, false)
      .map((token) => token.trim())
      .filter((token) => token !== '')
      .join(' ');
  } catch {
    return text; // 单次分词异常同样不影响写入路径
  }
}

/**
 * 查询侧：query → FTS5 MATCH 表达式；空串表示无有效检索词。
 *
 * 词间显式 AND 连接（保精度；FTS5 不接受括号组旁的隐式 AND）；复合词展开为「子词 AND-组 OR 整词」，
 * 如"会议纪要" → ("会议" "纪要" OR "会议纪要")，可命中 会议/纪要 分开出现的文档。
 * jieba 不可用时透传清洗后的 query（与未接分词前行为一致）。
 */
export function buildFtsMatchQuery(query: string): string {
  const sanitized = query.replace(/["']/g, ' ').trim();
  if (sanitized === '') return '';
  const jb = instance();
  if (!jb) return sanitized;
  try {
    const groups: string[] = [];
    for (const word of jb.cut(sanitized, false)) {
      if (!MEANINGFUL_TOKEN.test(word)) continue;
      const subwords = [...new Set(jb.cutForSearch(word, false))].filter(
        (token) => token !== word && MEANINGFUL_TOKEN.test(token),
      );
      groups.push(
        subwords.length > 0 ? `(${subwords.map(quote).join(' ')} OR ${quote(word)})` : quote(word),
      );
    }
    // 显式 AND：FTS5 不接受括号组与相邻短语之间的隐式 AND（`(…) "b"` / `"a" (…)` 均报语法错误）
    return groups.join(' AND ');
  } catch {
    return sanitized;
  }
}

/** phrase 引号包裹（token 内引号已在入口清洗，无需转义）。 */
function quote(token: string): string {
  return `"${token}"`;
}

/** 仅测试用：注入 loader（如恒返回 null 模拟原生绑定加载失败）并重置缓存；不传恢复默认。 */
export function __setSegmenterLoaderForTest(next?: JiebaLoader): void {
  loader = next ?? defaultLoader;
  jieba = undefined;
}
