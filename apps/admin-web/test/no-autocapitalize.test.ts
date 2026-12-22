/**
 * 全局关输入框自动首字母大写（utils/noAutoCapitalize.ts）：哪些元素算输入框、补哪四个属性、放开标记与已设属性不覆盖；
 * 无 DOM 环境时 install 是空操作。用假元素对象，不依赖 jsdom。
 */
import { describe, expect, it } from 'vitest';
import { ALLOW_AUTOCAP_ATTRIBUTE, NO_AUTOCAP_ATTRIBUTES, applyNoAutoCapitalize, installNoAutoCapitalize, isTextEntry, type AttributeTarget } from '../src/utils/noAutoCapitalize';

function fake(tagName: string, attrs: Record<string, string> = {}): AttributeTarget & { attrs: Record<string, string> } {
  const store: Record<string, string> = { ...attrs };
  return {
    tagName,
    attrs: store,
    getAttribute: (name) => (name in store ? store[name]! : null),
    hasAttribute: (name) => name in store,
    setAttribute: (name, value) => {
      store[name] = value;
    },
  };
}

describe('isTextEntry', () => {
  it('文本类 input（含缺省 type、password、url）、textarea、contenteditable 算输入框', () => {
    expect(isTextEntry(fake('INPUT'))).toBe(true);
    expect(isTextEntry(fake('input', { type: 'password' }))).toBe(true);
    expect(isTextEntry(fake('INPUT', { type: 'URL' }))).toBe(true);
    expect(isTextEntry(fake('TEXTAREA'))).toBe(true);
    expect(isTextEntry(fake('DIV', { contenteditable: 'true' }))).toBe(true);
    expect(isTextEntry(fake('DIV', { contenteditable: '' }))).toBe(true);
  });
  it('复选框 / 数字 / 范围 / 普通 div / contenteditable=false 不算', () => {
    expect(isTextEntry(fake('INPUT', { type: 'checkbox' }))).toBe(false);
    expect(isTextEntry(fake('INPUT', { type: 'number' }))).toBe(false);
    expect(isTextEntry(fake('INPUT', { type: 'range' }))).toBe(false);
    expect(isTextEntry(fake('DIV'))).toBe(false);
    expect(isTextEntry(fake('DIV', { contenteditable: 'false' }))).toBe(false);
  });
});

describe('applyNoAutoCapitalize', () => {
  it('补上 autocapitalize=off / autocorrect=off / spellcheck=false / writingsuggestions=false', () => {
    const input = fake('INPUT');
    expect(applyNoAutoCapitalize(input)).toBe(true);
    expect(input.attrs).toEqual(NO_AUTOCAP_ATTRIBUTES);
    expect(input.attrs.autocapitalize).toBe('off');
    // 再来一次不再改
    expect(applyNoAutoCapitalize(input)).toBe(false);
  });
  it('元素自己设过的属性不覆盖（如 JsonValueEditor 的 spellCheck={false}、显式 autocapitalize=sentences）', () => {
    const area = fake('TEXTAREA', { autocapitalize: 'sentences' });
    applyNoAutoCapitalize(area);
    expect(area.attrs.autocapitalize).toBe('sentences');
    expect(area.attrs.autocorrect).toBe('off');
  });
  it(`带 ${ALLOW_AUTOCAP_ATTRIBUTE} 的放开、非输入元素不动`, () => {
    const allowed = fake('TEXTAREA', { [ALLOW_AUTOCAP_ATTRIBUTE]: '' });
    expect(applyNoAutoCapitalize(allowed)).toBe(false);
    expect(allowed.attrs.autocapitalize).toBeUndefined();
    const box = fake('INPUT', { type: 'checkbox' });
    expect(applyNoAutoCapitalize(box)).toBe(false);
    expect(box.attrs).toEqual({ type: 'checkbox' });
  });
});

describe('installNoAutoCapitalize', () => {
  it('没有 document（node 测试环境）时是空操作，返回可调用的卸载函数', () => {
    const dispose = installNoAutoCapitalize(undefined);
    expect(typeof dispose).toBe('function');
    expect(() => dispose()).not.toThrow();
  });
});
