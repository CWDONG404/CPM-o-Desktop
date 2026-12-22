/**
 * 本地上下文估算的分词器 Python 解析（o5-adapter resolveTokenizerPython）：
 * 桌面版不能落到 PATH 里的 python3——从访达启动时先命中 /usr/bin/python3（Xcode 命令行工具占位程序），
 * 没装命令行工具的 Mac 会弹系统安装框；留空时依次用 CPM_TOKENIZER_PYTHON → 随包 Python（CPM_CALCULATE_PYTHON）→ python3。
 */
import { describe, expect, it } from 'vitest';
import { resolveTokenizerPython } from '../src/plugins/o5-adapter';

describe('resolveTokenizerPython', () => {
  it('配置了就用配置（去首尾空白）', () => {
    expect(resolveTokenizerPython(' /opt/py/bin/python3 ', { CPM_CALCULATE_PYTHON: '/bundle/python3' })).toBe('/opt/py/bin/python3');
  });

  it('留空：CPM_TOKENIZER_PYTHON 优先，其次桌面版随包 Python', () => {
    expect(resolveTokenizerPython('', { CPM_TOKENIZER_PYTHON: '/sdk/python3', CPM_CALCULATE_PYTHON: '/bundle/python3' })).toBe('/sdk/python3');
    expect(resolveTokenizerPython('', { CPM_CALCULATE_PYTHON: '/bundle/python3' })).toBe('/bundle/python3');
    expect(resolveTokenizerPython('  ', { CPM_TOKENIZER_PYTHON: '   ', CPM_CALCULATE_PYTHON: '/bundle/python3' })).toBe('/bundle/python3');
  });

  it('都没有：python3（开发机）', () => {
    expect(resolveTokenizerPython('', {})).toBe('python3');
  });
});
