/**
 * 本机转写结果的窄范围后处理（只修模型数字规整 ITN 的已知毛病，不做通用改写）。
 *
 * SenseVoice 开着 ITN（标点、英文大小写 AI / HTML、「一百二十个」→「120个」都靠它），但它在量词后面跟英文词时
 * 会把小数目也写成阿拉伯数字：「帮我写一个AI介绍的HTML」→「帮我写1个AI介绍的HTML」（10-04 用户实际遇到的），
 * 合成语音复现：「打开1个PDF文件」「帮我做2个PPT」「用1个GPU」——纯中文上下文里「一个 / 一杯 / 一张」保持汉字。
 * 所以只把**单独的** 1 / 2（不是多位数、小数、分数、编号、英文串的一部分）后面紧跟**计数量词**的，改回「一 / 两」：
 * - 「第2个」是序数，保留（「第两个」不通）；「第1个」→「第一个」；
 * - 不碰日期时间与可能是编号的量词（点 / 天 / 年 / 月 / 号 / 日 / 时 / 分 / 秒 / 周 / 层 / 期 / 届 / 楼）：「1月1号」「下午1点」照旧；
 * - 3 及以上不改（「3个PDF」在书面中文里很常见）。
 */

/** 计数量词（「一 / 两」后最常见的；不含可能是日期时间、编号的）。 */
const COUNT_CLASSIFIERS = '个位只条件张本次下些种份遍句首套台辆块杯瓶碗篇部支间家项场页行款批群双对把颗粒片封盘道回趟声眼步番阵样段';

/** 前一个字不能是数字 / 小数点 / 千分位 / 比例冒号 / 分数斜杠 / 百分号 / 英文字母 / 下划线 / 连字符（那就是更大的数或编号的一部分）。 */
const SMALL_COUNT = new RegExp(`(^|[^0-9.,:/%A-Za-z_\\-])([12])(?=[${COUNT_CLASSIFIERS}])`, 'g');

/** 「1个」→「一个」、「2个」→「两个」（「第2个」保留）；其它原样。 */
export function normalizeCountWords(text: string): string {
  return text.replace(SMALL_COUNT, (match: string, before: string, digit: string) => {
    if (digit === '2' && before === '第') return match;
    return `${before}${digit === '1' ? '一' : '两'}`;
  });
}

/** 本机转写结果的后处理入口（AsrCenter 对本机模型的结果统一过一遍；外部服务的结果原样保留）。 */
export function normalizeLocalTranscript(text: string): string {
  return normalizeCountWords(text);
}
