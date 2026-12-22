/**
 * 全局关掉输入框的「自动首字母大写 / 自动纠错 / 拼写检查 / 书写建议」（用户 10-12：所有输入框都不要把小写自动改成首字母大写）。
 *
 * 桌面壳是 WKWebView：macOS「键盘 › 文本输入」里的「自动大写单词首字母」「自动纠正拼写」会作用到网页输入框，
 * 填 Token / URL / 模型名 / 命令时首字母被改大写（如 `sk-…` 变成 `Sk-…`），浏览器里也有同类行为。
 * 做法：给页面上每个可输入元素补上 `autocapitalize="off"`、`autocorrect="off"`、`spellcheck="false"`、
 * `writingsuggestions="false"`——启动时扫一遍已有元素，之后用 MutationObserver 盯新挂上的（antd 弹层、二级弹窗都是后挂的）。
 * 元素自己写了 `data-allow-autocap` 的不动（需要自然语言纠错的输入框可以单独放开）；已显式设过的属性不覆盖。
 */

/** 会被补属性的 input type（缺省 type = text）。 */
const TEXT_INPUT_TYPES: ReadonlySet<string> = new Set(['', 'text', 'search', 'url', 'email', 'password', 'tel']);

/** 要补的属性与取值。 */
export const NO_AUTOCAP_ATTRIBUTES: Readonly<Record<string, string>> = {
  autocapitalize: 'off',
  autocorrect: 'off',
  spellcheck: 'false',
  writingsuggestions: 'false',
};

/** 放开（保留系统行为）的标记属性。 */
export const ALLOW_AUTOCAP_ATTRIBUTE = 'data-allow-autocap';

/** 最小元素接口（单测用假对象即可，不依赖 DOM 环境）。 */
export interface AttributeTarget {
  readonly tagName: string;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  setAttribute(name: string, value: string): void;
}

/** 是否是要处理的可输入元素：文本类 input、textarea、contenteditable。 */
export function isTextEntry(element: AttributeTarget): boolean {
  const tag = element.tagName.toUpperCase();
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') return TEXT_INPUT_TYPES.has((element.getAttribute('type') ?? '').toLowerCase());
  const editable = element.getAttribute('contenteditable');
  return editable !== null && editable.toLowerCase() !== 'false';
}

/** 给一个元素补属性；返回是否改动过（已放开 / 不是输入元素 / 都已设过 → false）。 */
export function applyNoAutoCapitalize(element: AttributeTarget): boolean {
  if (!isTextEntry(element) || element.hasAttribute(ALLOW_AUTOCAP_ATTRIBUTE)) return false;
  let changed = false;
  for (const [name, value] of Object.entries(NO_AUTOCAP_ATTRIBUTES)) {
    if (element.hasAttribute(name)) continue;
    element.setAttribute(name, value);
    changed = true;
  }
  return changed;
}

const SELECTOR = 'input, textarea, [contenteditable]';

/** 处理一个子树（自身 + 后代里的输入元素）。 */
function applyToTree(root: Element): void {
  applyNoAutoCapitalize(root);
  for (const element of Array.from(root.querySelectorAll(SELECTOR))) applyNoAutoCapitalize(element);
}

/**
 * 装到页面上：先扫一遍已有元素，再盯后续新增节点与 type / contenteditable 变化。返回卸载函数。
 * 没有 document / MutationObserver（SSR、测试环境）时什么都不做。
 */
export function installNoAutoCapitalize(doc: Document | undefined = typeof document !== 'undefined' ? document : undefined): () => void {
  if (doc === undefined || typeof MutationObserver === 'undefined') return () => undefined;
  const root = doc.documentElement;
  applyToTree(root);
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'attributes') {
        if (record.target instanceof Element) applyNoAutoCapitalize(record.target);
        continue;
      }
      for (const node of Array.from(record.addedNodes)) {
        if (node instanceof Element) applyToTree(node);
      }
    }
  });
  observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['type', 'contenteditable'] });
  return () => observer.disconnect();
}
