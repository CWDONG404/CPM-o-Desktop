/**
 * 桌面入口的启动阶段进度行（契约 v3 可选行：sidecar → 壳，桌面慢启动观测）：
 *   [cpm-harness:progress] <一行中文进度>
 * - 格式：前缀 + 空格 + 单行文本（换行压成空格、超长截断——壳按整行解析，多行会把契约拆坏）；
 * - 报告器（createStartupProgressReporter）：report 打 progress 行、上一阶段的耗时记进日志（注入 write/note/now 钉死时序）；
 *   finish 记最后一个阶段与全程耗时；只在 report 之后才有耗时可记（首个阶段没有「上一阶段」）。
 */
import { describe, expect, it } from 'vitest';
import { createStartupProgressReporter, formatProgressLine, PROGRESS_PREFIX } from '../src/desktop';

describe('formatProgressLine（契约 v3 可选行）', () => {
  it('前缀 + 空格 + 单行文本 + 换行', () => {
    expect(formatProgressLine('正在加载核心模块…')).toBe('[cpm-harness:progress] 正在加载核心模块…\n');
    expect(PROGRESS_PREFIX).toBe('[cpm-harness:progress]');
  });

  it('多行压成单行、首尾空白去掉', () => {
    expect(formatProgressLine('  正在\n准备\t运行环境…  ')).toBe('[cpm-harness:progress] 正在 准备 运行环境…\n');
  });
});

describe('createStartupProgressReporter', () => {
  function fakeClock(start: number) {
    let now = start;
    return { now: () => now, advance: (ms: number) => (now += ms) };
  }

  it('report 打 progress 行；上一阶段的耗时在下一个 report 时记日志', () => {
    const clock = fakeClock(10_000);
    const lines: string[] = [];
    const notes: string[] = [];
    const reporter = createStartupProgressReporter({
      write: (line) => lines.push(line),
      note: (message) => notes.push(message),
      now: clock.now,
    });
    reporter.report('正在准备运行环境…');
    expect(lines).toEqual(['[cpm-harness:progress] 正在准备运行环境…\n']);
    expect(notes).toEqual([]); // 首个阶段没有「上一阶段」

    clock.advance(1_234);
    reporter.report('正在加载核心模块…');
    expect(lines).toEqual([
      '[cpm-harness:progress] 正在准备运行环境…\n',
      '[cpm-harness:progress] 正在加载核心模块…\n',
    ]);
    expect(notes).toEqual(['启动阶段「正在准备运行环境…」完成，耗时 1234 ms']);
  });

  it('finish 记最后一个阶段 + 全程耗时；之后再次 finish 不重复', () => {
    const clock = fakeClock(0);
    const notes: string[] = [];
    const lines: string[] = [];
    const reporter = createStartupProgressReporter({ write: (l) => lines.push(l), note: (m) => notes.push(m), now: clock.now });
    reporter.report('正在启动本机服务…');
    clock.advance(500);
    reporter.finish();
    expect(notes).toEqual(['启动阶段「正在启动本机服务…」完成，耗时 500 ms（启动全程 500 ms）']);
    reporter.finish();
    expect(notes).toHaveLength(1);
    expect(lines).toEqual(['[cpm-harness:progress] 正在启动本机服务…\n']);
  });

  it('没 report 过就 finish：什么都不记', () => {
    const notes: string[] = [];
    const lines: string[] = [];
    createStartupProgressReporter({ write: (l) => lines.push(l), note: (m) => notes.push(m), now: () => 42 }).finish();
    expect(notes).toEqual([]);
    expect(lines).toEqual([]);
  });
});
