/**
 * 口播去 Markdown（纯函数）：后台结论常带 Markdown（加粗、标题、编号列表、表格、分隔线、链接、emoji），
 * 前台语音模型照着念会念出「星号星号」「井号」「竖线」或网址。这里把它压成能直接念的口语纯文本：
 * - 去掉加粗 / 斜体 / 行内代码 / 标题符号 / 引用符号 / 分隔线；代码块整段换成「（代码见屏幕）」；
 * - 列表项改用「；」连接成一句；
 * - 表格按行压成「A：B，C」（表头行与对齐行不念）；
 * - 网址、Markdown 链接目标、裸域名去掉（链接文字保留）；emoji 去掉；
 * - 结果 ≤2048B。
 * 只用于前台口播出口（delegate_task 的结论、澄清句、进度句）；界面与库里保存原文。
 */
/** 口播文本字节上限（红线 §14.4：前台回填 ≤2048B）。 */
const SPOKEN_MAX_BYTES = 2_048;

/** 按 UTF-8 字节截断（不切半个字，超出时尾部带「…」）。本文件自带一份，免得与 progress-speech 互相引用。 */
function clipUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let out = '';
  for (const char of text) {
    if (Buffer.byteLength(`${out}${char}…`, 'utf8') > maxBytes) break;
    out += char;
  }
  return `${out}…`;
}

const EMOJI = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{FE0F}\u{20E3}\u{200D}]/gu;
const URL = /\bhttps?:\/\/[^\s)）\]】」，。；、]+/giu;
const TLD = '(?:com|cn|net|org|io|ai|co|gov|edu|info|app|dev|top|xyz)(?:\\.[a-z]{2})?';
/** 主机名式的裸域名（www. 开头、两级以上子域如 m.ceair.com / airchina.com.cn、或带路径）——念不出来，去掉。 */
const HOST_DOMAIN = new RegExp(
  `\\b(?:www\\.[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.${TLD}|[a-z0-9-]+\\.[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.${TLD}|[a-z0-9-]+\\.${TLD}\\/[^\\s，。；、)）]*)`,
  'giu',
);
/** 只占一对括号的单级域名（「来源：国家气象中心（nmc.cn）」）——是出处注脚，去掉；正文里的品牌名（Trip.com）保留。 */
const PAREN_DOMAIN = new RegExp(`[（(]\\s*[a-z0-9-]+\\.${TLD}\\s*[)）]`, 'giu');

/** 一行内的行内格式：链接留文字、去网址 / 域名、去加粗斜体与行内代码、去 emoji。 */
function inline(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(URL, '')
    .replace(PAREN_DOMAIN, '')
    .replace(HOST_DOMAIN, '')
    .replace(/(\*\*|__)(.+?)\1/gu, '$2')
    .replace(/(^|[^\w*])\*(?!\s)([^*\n]+?)\*(?!\w)/gu, '$1$2')
    .replace(/`([^`]+)`/gu, '$1')
    .replace(EMOJI, '')
    .replace(/\s*[（(]\s*[)）]/gu, '')
    .replace(/[ \t]{2,}/gu, ' ')
    .trim()
    // 值被去掉后的残标点（「东航：m.ceair.com」→「东航」）
    .replace(/\s*[：:]\s*$/u, '');
}

/** 句末补标点（已有句末标点就不补；英文句号也算——英文会话的结论「…sunny.」不再被补成「sunny.。」）。 */
function endSentence(text: string): string {
  if (text === '') return text;
  return /[。！？!?；;：:…」』.]$/u.test(text) ? text : `${text}。`;
}

/** 表格行 → 单元格（去两侧竖线）。 */
function cells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/u, '')
    .replace(/\|$/u, '')
    .split('|')
    .map((cell) => inline(cell))
    .filter((cell) => cell !== '');
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/u.test(line);
}

/** Markdown → 能直接念的口语纯文本（≤2048B）。纯文本输入原样返回（只做空白规整）。 */
export function toSpokenText(markdown: string): string {
  const lines = markdown.replace(/\r\n?/gu, '\n').split('\n');
  const parts: string[] = [];
  let list: string[] = [];
  const flushList = (): void => {
    if (list.length === 0) return;
    parts.push(endSentence(list.map((item) => item.replace(/[。；;，,]$/u, '')).join('；')));
    list = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]!;
    const line = raw.trim();
    // 代码块：整段不念
    if (/^(```|~~~)/u.test(line)) {
      flushList();
      let end = index + 1;
      while (end < lines.length && !/^(```|~~~)/u.test(lines[end]!.trim())) end += 1;
      parts.push('（代码见屏幕）');
      index = end;
      continue;
    }
    if (line === '' || /^([-*_])\1{2,}$/u.test(line.replace(/\s/gu, ''))) {
      flushList();
      continue;
    }
    // 表格：表头（后面紧跟对齐行）与对齐行不念，数据行压成「A：B，C」
    if (line.includes('|') && (isTableSeparator(lines[index + 1] ?? '') || isTableSeparator(line) || /^\|.*\|$/u.test(line))) {
      flushList();
      if (isTableSeparator(line) || isTableSeparator(lines[index + 1] ?? '')) continue;
      const row = cells(line);
      if (row.length === 0) continue;
      parts.push(endSentence(row.length === 1 ? row[0]! : `${row[0]}：${row.slice(1).join('，')}`));
      continue;
    }
    const listItem = /^(?:[-*+•]|\d{1,3}[.、)）])\s+(.*)$/u.exec(line);
    if (listItem !== null) {
      const item = inline(listItem[1]!);
      if (item !== '') list.push(item);
      continue;
    }
    flushList();
    const text = inline(line.replace(/^#{1,6}\s+/u, '').replace(/^>+\s?/u, ''));
    if (text !== '') parts.push(endSentence(text));
  }
  flushList();
  const spoken = parts.join('').replace(/[ \t]+/gu, ' ').replace(/。{2,}/gu, '。').trim();
  return clipUtf8(spoken, SPOKEN_MAX_BYTES);
}
