/**
 * 后台大脑停滞检测（stall-detector 纯函数模块）：
 * - 动作指纹：键序无关、易变键（时间戳 / trace / nonce，含嵌套）被剔除、工具名与参数值变化可分辨；
 * - 结果指纹：空白规范化、成功与失败即使正文相同也分得开；
 * - 检测器：不同动作 / 交替动作不误报；同动作同结果连续重复触发 repeat；同动作连续报错（结果可不同）触发 error-loop；
 *   warn（首次越过阈值）→ stall（继续越过）升级；阈值可配；成功 / 换结果会打断连续段；窗口下限抬到 ≥ stall 阈值。
 * 全纯函数，不连任何模型 / 服务 / DB。
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_STALL_THRESHOLD,
  StallDetector,
  actionFingerprint,
  evaluateWindow,
  fingerprintStep,
  normalizeResultText,
  resolveStallOptions,
  resultFingerprint,
  type StepFingerprint,
  type ToolStep,
} from '../src/plugins/brain/stall-detector';

/** 简写构造一步：默认成功、空结果。 */
const step = (toolName: string, args: unknown = {}, resultText = 'ok', isError = false): ToolStep => ({ toolName, args, resultText, isError });

describe('动作指纹 actionFingerprint', () => {
  it('对象键序无关：{a,b} 与 {b,a} 同指纹', () => {
    expect(actionFingerprint('t', { a: 1, b: 2 })).toBe(actionFingerprint('t', { b: 2, a: 1 }));
  });

  it('忽略易变键（时间戳等），含嵌套层级', () => {
    expect(actionFingerprint('t', { a: 1, timestamp: 1 })).toBe(actionFingerprint('t', { a: 1, timestamp: 999 }));
    expect(actionFingerprint('t', { outer: { a: 1, ts: 'x' } })).toBe(actionFingerprint('t', { outer: { a: 1, ts: 'y' } }));
  });

  it('参数值 / 工具名变化可分辨', () => {
    expect(actionFingerprint('t', { a: 1 })).not.toBe(actionFingerprint('t', { a: 2 }));
    expect(actionFingerprint('t1', {})).not.toBe(actionFingerprint('t2', {}));
  });

  it('数组保序（顺序是语义，不被当易变）', () => {
    expect(actionFingerprint('t', { xs: [1, 2] })).not.toBe(actionFingerprint('t', { xs: [2, 1] }));
  });

  it('易变键集合可自定义（覆盖缺省）', () => {
    expect(actionFingerprint('t', { page: 1 }, ['page'])).toBe(actionFingerprint('t', { page: 2 }, ['page']));
    // 缺省集合不含 page：仍可分辨
    expect(actionFingerprint('t', { page: 1 })).not.toBe(actionFingerprint('t', { page: 2 }));
  });

  it('环引用不抛错（折成 [cycle]）', () => {
    const a: Record<string, unknown> = { k: 1 };
    a.self = a;
    expect(() => actionFingerprint('t', a)).not.toThrow();
  });
});

describe('结果指纹 resultFingerprint / normalizeResultText', () => {
  it('空白规范化：多余空白 / 换行折叠后同指纹', () => {
    expect(normalizeResultText('  ok   done\n')).toBe('ok done');
    expect(resultFingerprint('ok   done\n', false)).toBe(resultFingerprint('ok done', false));
  });

  it('成功与失败即使正文相同也分得开', () => {
    expect(resultFingerprint('x', true)).not.toBe(resultFingerprint('x', false));
  });

  it('超长结果截断到上限（不把超长正文整个喂进指纹）', () => {
    const long = 'z'.repeat(10_000);
    expect(normalizeResultText(long, 100)).toHaveLength(100);
  });
});

describe('fingerprintStep', () => {
  it('折出 action/result/isError 三字段，与独立指纹一致', () => {
    const fp = fingerprintStep(step('read', { path: 'a' }, 'content', false));
    expect(fp.action).toBe(actionFingerprint('read', { path: 'a' }));
    expect(fp.result).toBe(resultFingerprint('content', false));
    expect(fp.isError).toBe(false);
  });
});

describe('resolveStallOptions（阈值归一）', () => {
  it('缺省：warn=3、stall=4、window≥8', () => {
    const o = resolveStallOptions();
    expect(o.warnThreshold).toBe(DEFAULT_STALL_THRESHOLD);
    expect(o.warnThreshold).toBe(3);
    expect(o.stallThreshold).toBe(4);
    expect(o.windowSize).toBeGreaterThanOrEqual(8);
  });

  it('threshold 可配；stall 钳到 ≥ warn+1；window 抬到 ≥ stall', () => {
    expect(resolveStallOptions({ threshold: 2 })).toMatchObject({ warnThreshold: 2, stallThreshold: 3 });
    // warn 最低 2（单次不算重复）
    expect(resolveStallOptions({ threshold: 1 }).warnThreshold).toBe(2);
    // stall 传得过小被钳上去
    expect(resolveStallOptions({ threshold: 3, stallThreshold: 3 }).stallThreshold).toBe(4);
    // window 传得过小被抬到 stall
    expect(resolveStallOptions({ threshold: 3, windowSize: 2 }).windowSize).toBe(4);
  });
});

describe('StallDetector — 不误报', () => {
  it('不同动作连续多步：一直 none', () => {
    const d = new StallDetector();
    for (const name of ['a', 'b', 'c', 'd', 'e']) {
      expect(d.record(step(name)).kind).toBe('none');
    }
  });

  it('交替同两个动作（abab…）：连续段被打断，一直 none', () => {
    const d = new StallDetector();
    const names = ['a', 'b', 'a', 'b', 'a', 'b'];
    for (const name of names) expect(d.record(step(name)).kind).toBe('none');
  });

  it('交替报错（x_err / y_err 轮流）：error-loop 不误报', () => {
    const d = new StallDetector();
    const seq: Array<[string, string]> = [
      ['x', 'e1'],
      ['y', 'e2'],
      ['x', 'e3'],
      ['y', 'e4'],
    ];
    for (const [name, msg] of seq) expect(d.record(step(name, {}, msg, true)).kind).toBe('none');
  });
});

describe('StallDetector — repeat（同动作同结果）', () => {
  it('连续第 3 次相同动作+结果 → warn（pattern=repeat, repeats=3）', () => {
    const d = new StallDetector();
    expect(d.record(step('a', { q: 1 }, 'same')).kind).toBe('none');
    expect(d.record(step('a', { q: 1 }, 'same')).kind).toBe('none');
    const v = d.record(step('a', { q: 1 }, 'same'));
    expect(v.kind).toBe('warn');
    if (v.kind !== 'none') {
      expect(v.pattern).toBe('repeat');
      expect(v.repeats).toBe(3);
      expect(v.actionFingerprint).toBe(actionFingerprint('a', { q: 1 }));
    }
  });

  it('换了结果就打断连续段（同动作但结果不同 → 重新计数）', () => {
    const d = new StallDetector();
    d.record(step('a', {}, 'r1'));
    d.record(step('a', {}, 'r1'));
    expect(d.record(step('a', {}, 'r2')).kind).toBe('none'); // 结果变 → 重置
    expect(d.record(step('a', {}, 'r2')).kind).toBe('none'); // 只累计到 2
  });
});

describe('StallDetector — error-loop（同动作反复报错，结果文本可不同）', () => {
  it('同动作连续报错 3 次（错误正文各不同）→ warn（pattern=error-loop）', () => {
    const d = new StallDetector();
    expect(d.record(step('x', { p: 1 }, '[工具失败] x：boom 1', true)).kind).toBe('none');
    expect(d.record(step('x', { p: 1 }, '[工具失败] x：boom 2', true)).kind).toBe('none');
    const v = d.record(step('x', { p: 1 }, '[工具失败] x：boom 3', true));
    expect(v.kind).toBe('warn');
    if (v.kind !== 'none') {
      expect(v.pattern).toBe('error-loop'); // 结果各异，repeat 数不上去，靠 error-loop
      expect(v.repeats).toBe(3);
    }
  });

  it('中途一次成功会打断报错连续段', () => {
    const d = new StallDetector();
    d.record(step('x', {}, 'e1', true));
    d.record(step('x', {}, 'e2', true));
    expect(d.record(step('x', {}, 'ok', false)).kind).toBe('none'); // 成功
    expect(d.record(step('x', {}, 'e3', true)).kind).toBe('none'); // 报错连续段从这里才重起
  });
});

describe('StallDetector — warn → stall 升级', () => {
  it('同动作同结果：第 3 次 warn，第 4 次升级 stall', () => {
    const d = new StallDetector();
    d.record(step('a', {}, 'same'));
    d.record(step('a', {}, 'same'));
    expect(d.record(step('a', {}, 'same')).kind).toBe('warn');
    const v = d.record(step('a', {}, 'same'));
    expect(v.kind).toBe('stall');
    if (v.kind !== 'none') expect(v.repeats).toBe(4);
  });

  it('error-loop 同样会从 warn 升到 stall', () => {
    const d = new StallDetector();
    for (let i = 0; i < 2; i++) d.record(step('x', {}, `e${i}`, true));
    expect(d.record(step('x', {}, 'e2', true)).kind).toBe('warn');
    expect(d.record(step('x', {}, 'e3', true)).kind).toBe('stall');
  });
});

describe('StallDetector — 阈值可配', () => {
  it('threshold=2：第 2 次 warn、第 3 次 stall', () => {
    const d = new StallDetector({ threshold: 2 });
    expect(d.record(step('a', {}, 's')).kind).toBe('none');
    expect(d.record(step('a', {}, 's')).kind).toBe('warn');
    expect(d.record(step('a', {}, 's')).kind).toBe('stall');
  });

  it('threshold=4：前 3 次不告警、第 4 次才 warn', () => {
    const d = new StallDetector({ threshold: 4 });
    for (let i = 0; i < 3; i++) expect(d.record(step('a', {}, 's')).kind).toBe('none');
    expect(d.record(step('a', {}, 's')).kind).toBe('warn');
  });

  it('自定义 stallThreshold：warn 可持续多步再升级 stall', () => {
    const d = new StallDetector({ threshold: 3, stallThreshold: 6 });
    const kinds: string[] = [];
    for (let i = 0; i < 6; i++) kinds.push(d.record(step('a', {}, 's')).kind);
    expect(kinds).toEqual(['none', 'none', 'warn', 'warn', 'warn', 'stall']);
  });
});

describe('StallDetector — 窗口与控制', () => {
  it('windowSize 被抬到 ≥ stall 阈值：小窗口也能数到 stall', () => {
    const d = new StallDetector({ threshold: 3, windowSize: 2 });
    expect(d.config.windowSize).toBe(4);
    d.record(step('a', {}, 's'));
    d.record(step('a', {}, 's'));
    d.record(step('a', {}, 's'));
    expect(d.record(step('a', {}, 's')).kind).toBe('stall');
  });

  it('reset 清空窗口后重新计数；peek 只读不喂入', () => {
    const d = new StallDetector();
    d.record(step('a', {}, 's'));
    d.record(step('a', {}, 's'));
    expect(d.record(step('a', {}, 's')).kind).toBe('warn');
    expect(d.peek().kind).toBe('warn'); // peek 不改变窗口
    expect(d.peek().kind).toBe('warn');
    d.reset();
    expect(d.peek().kind).toBe('none');
    expect(d.record(step('a', {}, 's')).kind).toBe('none'); // 从头计
  });

  it('滑动窗口：被挤出的旧步不参与判定', () => {
    const d = new StallDetector({ threshold: 3, windowSize: 4 });
    // 先灌 4 步不同动作把窗口填满，再来同动作，旧的 a 早被挤掉
    d.record(step('a', {}, 's'));
    d.record(step('b'));
    d.record(step('c'));
    d.record(step('a', {}, 's'));
    expect(d.record(step('a', {}, 's')).kind).toBe('none'); // 窗口里只有尾部 2 个 a（b/c 把更早的 a 隔开）
  });
});

describe('evaluateWindow（纯函数直测）', () => {
  const opts = resolveStallOptions({ threshold: 3 });
  const fp = (action: string, result: string, isError = false): StepFingerprint => ({ action, result, isError });

  it('空窗口 → none', () => {
    expect(evaluateWindow([], opts)).toEqual({ kind: 'none' });
  });

  it('尾部 3 个相同 → warn，带阈值字段', () => {
    const v = evaluateWindow([fp('a', 'r'), fp('a', 'r'), fp('a', 'r')], opts);
    expect(v.kind).toBe('warn');
    if (v.kind !== 'none') {
      expect(v.warnThreshold).toBe(3);
      expect(v.stallThreshold).toBe(4);
    }
  });

  it('只看尾部连续段：前缀相同但被打断不算', () => {
    const v = evaluateWindow([fp('a', 'r'), fp('a', 'r'), fp('b', 'r'), fp('a', 'r')], opts);
    expect(v.kind).toBe('none');
  });
});
