/**
 * 浏览器伴读 Chrome 扩展（packages/core/src/plugins/reading-companion/extension/）：
 * - reading-core.js 纯逻辑（截断、编号校验、导览状态机、自动排步、分页、受限地址、退避、文案）；
 * - 与 @cpmo/protocol reading-companion 契约逐项一致；
 * - 静态检查：manifest 与目录文件一一对应、config.js 占位形状、不拼 innerHTML、CSS 全部限定在 __cpmo- 类上、每个文件语法正确；
 * - content.js / background.js 在假 DOM / 假 chrome / 假 WebSocket 里跑通命令与事件路径（工作区没有 jsdom，不加依赖）。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  READING_COMPANION_ACTIONS,
  READING_COMPANION_CLOSE,
  READING_COMPANION_DEFAULT_PORT,
  READING_COMPANION_EVENT_NAMES,
  READING_COMPANION_EXTENSION_ERROR_CODES,
  READING_COMPANION_PROTOCOL_VERSION,
} from '../../protocol/src/reading-companion';

const EXT_DIR = path.resolve(__dirname, '../src/plugins/reading-companion/extension');
const read = (name: string): string => fs.readFileSync(path.join(EXT_DIR, name), 'utf8');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const requireCjs = createRequire(__filename);
const core: Any = requireCjs(path.join(EXT_DIR, 'reading-core.js'));

const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

async function settle(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
}

// ─────────────────────────────────────────────────────────────
// reading-core.js
// ─────────────────────────────────────────────────────────────

describe('reading-core：契约一致性', () => {
  it('错误码 / 命令 / 事件 / 关闭码 / 帧版本与 @cpmo/protocol 一致', () => {
    expect([...core.EXTENSION_ERROR_CODES]).toEqual([...READING_COMPANION_EXTENSION_ERROR_CODES]);
    expect([...core.CONTENT_ACTIONS, ...core.BACKGROUND_ACTIONS].sort()).toEqual([...READING_COMPANION_ACTIONS].sort());
    expect([...core.USER_EVENT_NAMES, 'page_changed'].sort()).toEqual([...READING_COMPANION_EVENT_NAMES].sort());
    expect({ ...core.CLOSE }).toEqual({ ...READING_COMPANION_CLOSE });
    expect(core.PROTOCOL_VERSION).toBe(READING_COMPANION_PROTOCOL_VERSION);
  });

  it('导出对象冻结（content script 与页面共用 isolated world 内的全局，防误改）', () => {
    expect(Object.isFrozen(core)).toBe(true);
    expect(Object.isFrozen(core.LIMITS)).toBe(true);
    expect(Object.isFrozen(core.STRINGS.zh)).toBe(true);
  });
});

describe('reading-core：文本', () => {
  it('normalizeSpace 折叠空白、容忍 null', () => {
    expect(core.normalizeSpace('  a \n\t b  ')).toBe('a b');
    expect(core.normalizeSpace(null)).toBe('');
    expect(core.normalizeSpace(undefined)).toBe('');
    expect(core.normalizeSpace(12)).toBe('12');
  });

  it('truncate 按码点截断，emoji 不会被切成半个代理对', () => {
    expect(core.truncate('abcdef', 3)).toBe('abc');
    expect(core.truncate('abc', 10)).toBe('abc');
    expect(core.truncate('😀😀😀', 2)).toBe('😀😀');
    expect(core.truncate('a😀b', 2)).toBe('a😀');
    expect(core.truncate('中文字符', 2)).toBe('中文');
    const cut = core.truncate('😀'.repeat(100), 80);
    expect(Array.from(cut)).toHaveLength(80);
    expect(cut).not.toMatch(/[\uD800-\uDBFF]$/);
    expect(core.truncate('abc', 0)).toBe('');
    expect(core.truncate('abc', -5)).toBe('');
    expect(core.truncate(null, 5)).toBe('');
  });

  it('clip = 折叠空白 + 截断', () => {
    expect(core.clip('  hello   world  ', 7)).toBe('hello w');
    expect(core.clip('😀 😀  😀', 3)).toBe('😀 😀');
  });
});

describe('reading-core：参数', () => {
  it('parseBlockId 只认正整数（数字或纯数字串）', () => {
    expect(core.parseBlockId(1)).toBe(1);
    expect(core.parseBlockId(42)).toBe(42);
    expect(core.parseBlockId('7')).toBe(7);
    expect(core.parseBlockId(' 8 ')).toBe(8);
    expect(core.parseBlockId(5.0)).toBe(5);
    for (const bad of [0, -1, '-3', 1.5, '2.5', NaN, Infinity, '', ' ', 'abc', '3a', null, undefined, {}, [], true, '0x10', 2 ** 60]) {
      expect(core.parseBlockId(bad), String(bad)).toBeNull();
    }
    expect(core.isBlockId(3)).toBe(true);
    expect(core.isBlockId(-3)).toBe(false);
  });

  it('optionalBlock：缺省 / 合法 / 非法三态', () => {
    expect(core.optionalBlock(undefined)).toEqual({ ok: true, value: undefined });
    expect(core.optionalBlock(null)).toEqual({ ok: true, value: undefined });
    expect(core.optionalBlock('')).toEqual({ ok: true, value: undefined });
    expect(core.optionalBlock('12')).toEqual({ ok: true, value: 12 });
    expect(core.optionalBlock(-1)).toEqual({ ok: false });
    expect(core.optionalBlock(NaN)).toEqual({ ok: false });
    expect(core.optionalBlock('div > p')).toEqual({ ok: false });
  });

  it('parseBlockList：逗号串 / 数组 → 去重、丢非法、最多 12 个', () => {
    expect(core.parseBlockList('2,5, 7')).toEqual([2, 5, 7]);
    expect(core.parseBlockList('2，5、7；9 10')).toEqual([2, 5, 7, 9, 10]);
    expect(core.parseBlockList('3,3,abc,-1,0,4.5,4')).toEqual([3, 4]);
    expect(core.parseBlockList([1, '2', 2, 'x', -5])).toEqual([1, 2]);
    expect(core.parseBlockList(9)).toEqual([9]);
    expect(core.parseBlockList('1,2,3,4,5,6,7,8,9,10,11,12,13,14')).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(core.parseBlockList('')).toEqual([]);
    expect(core.parseBlockList(undefined)).toEqual([]);
    expect(core.parseBlockList({})).toEqual([]);
  });

  it('flag：只认 true / "true" / 1 / "1"', () => {
    for (const v of [true, 'true', 1, '1']) expect(core.flag(v)).toBe(true);
    for (const v of [false, 'false', 0, '0', 'yes', undefined, null, 2]) expect(core.flag(v)).toBe(false);
  });

  it('clampPage：limit 缺省 40、范围 1..80；offset 夹到 [0, total]', () => {
    expect(core.clampPage(undefined, undefined, 100)).toEqual({ offset: 0, limit: 40, start: 0, end: 40 });
    expect(core.clampPage(10, 20, 100)).toEqual({ offset: 10, limit: 20, start: 10, end: 30 });
    expect(core.clampPage(0, 500, 100)).toMatchObject({ limit: 80, end: 80 });
    expect(core.clampPage(0, 0, 100)).toMatchObject({ limit: 1, end: 1 });
    expect(core.clampPage(0, -3, 100)).toMatchObject({ limit: 1 });
    expect(core.clampPage(-5, 10, 100)).toMatchObject({ offset: 0, start: 0, end: 10 });
    expect(core.clampPage(95, 40, 100)).toMatchObject({ offset: 95, end: 100 });
    expect(core.clampPage(150, 40, 100)).toMatchObject({ offset: 100, start: 100, end: 100 });
    expect(core.clampPage('5', '10', 100)).toMatchObject({ offset: 5, limit: 10 });
    expect(core.clampPage('abc', 'x', 3)).toEqual({ offset: 0, limit: 40, start: 0, end: 3 });
    expect(core.clampPage(2.9, 3.7, 10)).toMatchObject({ offset: 2, limit: 3, end: 5 });
    expect(core.clampPage(0, 10, 0)).toEqual({ offset: 0, limit: 10, start: 0, end: 0 });
  });
});

describe('reading-core：错误', () => {
  it('makeError 只出契约里的码，未知码落 script_error', () => {
    for (const code of READING_COMPANION_EXTENSION_ERROR_CODES) expect(core.makeError(code, 'x')).toEqual({ code, message: 'x' });
    expect(core.makeError('nope', 'm')).toEqual({ code: 'script_error', message: 'm' });
    expect(core.makeError('bad_args')).toEqual({ code: 'bad_args', message: '' });
    expect(Array.from(core.makeError('bad_args', 'y'.repeat(2000)).message)).toHaveLength(core.LIMITS.errorMessage);
  });

  it('toErrorPayload：带合法码的原样保留，运行时异常记 script_error', () => {
    expect(core.toErrorPayload({ code: 'no_tour', message: '' })).toEqual({ code: 'no_tour', message: '' });
    expect(core.toErrorPayload(new TypeError('boom'))).toEqual({ code: 'script_error', message: 'boom' });
    expect(core.toErrorPayload('raw')).toEqual({ code: 'script_error', message: 'raw' });
    expect(core.toErrorPayload({ code: 'evil', message: 'x' })).toEqual({ code: 'script_error', message: 'x' });
    expect(core.toErrorPayload(undefined)).toEqual({ code: 'script_error', message: '' });
  });
});

describe('reading-core：导览状态机', () => {
  const steps = [
    { block: 1, note: 'a' },
    { block: 2, note: 'b' },
    { block: 3, note: 'c' },
  ];

  it('createTour：空步骤返回 null；start 夹到范围', () => {
    expect(core.createTour([], 0)).toBeNull();
    expect(core.createTour(undefined, 0)).toBeNull();
    expect(core.createTour(steps, undefined).index).toBe(0);
    expect(core.createTour(steps, 2).index).toBe(2);
    expect(core.createTour(steps, 99).index).toBe(2);
    expect(core.createTour(steps, -4).index).toBe(0);
    expect(core.createTour(steps, '1').index).toBe(1);
    expect(core.createTour(steps, 'x').index).toBe(0);
  });

  it('createTour 拷贝步骤数组，不被调用方后续修改影响', () => {
    const src = steps.slice();
    const t = core.createTour(src, 0);
    src.push({ block: 9, note: 'z' });
    expect(t.steps).toHaveLength(3);
  });

  it('next / prev 到头停住；goto 夹到范围；迁移不改原状态', () => {
    const t0 = core.createTour(steps, 0);
    const t1 = core.tourNext(t0);
    expect(t0.index).toBe(0);
    expect(t1.index).toBe(1);
    expect(core.tourNext(core.tourNext(t1)).index).toBe(2);
    expect(core.tourPrev(t0).index).toBe(0);
    expect(core.tourGoto(t0, 2).index).toBe(2);
    expect(core.tourGoto(t0, 50).index).toBe(2);
    expect(core.tourGoto(t0, -1).index).toBe(0);
    expect(core.tourEnd()).toBeNull();
    expect(core.tourNext(null)).toBeNull();
  });

  it('tourCurrent / tourIsLast / tourSnapshot', () => {
    const t = core.createTour(steps, 1);
    expect(core.tourCurrent(t)).toEqual({ block: 2, note: 'b' });
    expect(core.tourIsLast(t)).toBe(false);
    expect(core.tourIsLast(core.tourNext(t))).toBe(true);
    expect(core.tourIsLast(null)).toBe(false);
    expect(core.tourCurrent(null)).toBeNull();
    expect(core.tourSnapshot(t)).toEqual({ active: true, index: 1, total: 3, block: 2, note: 'b' });
    expect(core.tourSnapshot(null)).toEqual({ active: false });
  });

  it('tourControl：模型驱动翻页', () => {
    const t = core.createTour(steps, 0);
    expect(core.tourControl(null, 'next')).toEqual({ ok: false, error: { code: 'no_tour', message: '' } });
    expect(core.tourControl(t, 'next')).toMatchObject({ ok: true, ended: false, tour: { index: 1 } });
    expect(core.tourControl(t, 'prev')).toMatchObject({ ok: true, tour: { index: 0 } });
    expect(core.tourControl(t, 'goto', 2)).toMatchObject({ ok: true, tour: { index: 2 } });
    expect(core.tourControl(t, 'goto', '1')).toMatchObject({ ok: true, tour: { index: 1 } });
    expect(core.tourControl(t, 'goto')).toMatchObject({ ok: false, error: { code: 'bad_args' } });
    expect(core.tourControl(t, 'goto', 'abc')).toMatchObject({ ok: false, error: { code: 'bad_args' } });
    expect(core.tourControl(t, 'end')).toEqual({ ok: true, tour: null, ended: true });
    expect(core.tourControl(t, 'jump')).toMatchObject({ ok: false, error: { code: 'bad_args' } });
    // 最后一步再 next：停在最后一步（模型翻页不结束导览）
    const last = core.createTour(steps, 2);
    expect(core.tourControl(last, 'next')).toMatchObject({ ok: true, ended: false, tour: { index: 2 } });
  });

  it('userTourAction：用户点按钮——最后一步「完成」= tour_end；第一步「上一步」不动不发', () => {
    const t0 = core.createTour(steps, 0);
    expect(core.userTourAction(t0, 'next')).toMatchObject({ event: 'tour_step', tour: { index: 1 } });
    expect(core.userTourAction(t0, 'prev')).toEqual({ tour: t0, event: null });
    expect(core.userTourAction(core.createTour(steps, 1), 'prev')).toMatchObject({ event: 'tour_step', tour: { index: 0 } });
    expect(core.userTourAction(core.createTour(steps, 2), 'next')).toEqual({ tour: null, event: 'tour_end' });
    expect(core.userTourAction(t0, 'end')).toEqual({ tour: null, event: 'tour_end' });
    expect(core.userTourAction(t0, 'weird')).toEqual({ tour: t0, event: null });
    expect(core.userTourAction(null, 'next')).toEqual({ tour: null, event: null });
  });
});

describe('reading-core：导览步骤', () => {
  it('normalizeSteps：缺省 = 空；必须有 block 或 text；非法编号 bad_args；最多 12 步', () => {
    expect(core.normalizeSteps(undefined)).toEqual({ ok: true, steps: [] });
    expect(core.normalizeSteps(null)).toEqual({ ok: true, steps: [] });
    expect(core.normalizeSteps([])).toEqual({ ok: true, steps: [] });
    expect(core.normalizeSteps('2,3')).toMatchObject({ ok: false, error: { code: 'bad_args', message: 'arg=steps' } });
    expect(core.normalizeSteps([{ block: 2, note: ' 讲这里 ' }, { text: '  价格  表 ', note: 'x' }, 7, '8'])).toEqual({
      ok: true,
      steps: [
        { block: 2, note: '讲这里' },
        { text: '价格 表', note: 'x' },
        { block: 7, note: '' },
        { block: 8, note: '' },
      ],
    });
    expect(core.normalizeSteps([{ note: 'x' }])).toMatchObject({ ok: false, error: { code: 'bad_args', message: 'arg=steps[0]' } });
    expect(core.normalizeSteps([{ block: 1 }, { block: -2 }])).toMatchObject({ ok: false, error: { message: 'arg=steps[1].block' } });
    expect(core.normalizeSteps([{ block: 'div > p' }])).toMatchObject({ ok: false });
    expect(core.normalizeSteps([null])).toMatchObject({ ok: false });
    expect(core.normalizeSteps([[1]])).toMatchObject({ ok: false });
    const many = Array.from({ length: 20 }, (_v, i) => ({ block: i + 1 }));
    expect(core.normalizeSteps(many).steps).toHaveLength(12);
    const long = core.normalizeSteps([{ block: 1, note: '字'.repeat(900) }]).steps[0].note;
    expect(Array.from(long)).toHaveLength(core.LIMITS.note);
  });

  it('defaultNote：标题优先，否则正文开头 ≤60 字', () => {
    expect(core.defaultNote('  定价  ', '正文')).toBe('定价');
    expect(core.defaultNote('', '这'.repeat(100))).toBe('这'.repeat(60));
    expect(core.defaultNote(undefined, undefined)).toBe('');
  });

  it('buildAutoSteps：≤8 步，讲解词 = 标题 || 正文开头，跳过无效编号与空模块', () => {
    const blocks = Array.from({ length: 12 }, (_v, i) => ({ block: i + 1, heading: i % 2 ? `标题${i}` : '', text: `正文 ${i} `.repeat(30) }));
    const steps = core.buildAutoSteps(blocks);
    expect(steps).toHaveLength(8);
    expect(steps[1]).toEqual({ block: 2, note: '标题1' });
    expect(Array.from(steps[0].note).length).toBeLessThanOrEqual(60);
    expect(steps[0].note.startsWith('正文 0')).toBe(true);
    expect(core.buildAutoSteps([{ block: -1, heading: 'x' }, { block: 2, heading: '', text: '' }, { block: 3, heading: 'ok' }])).toEqual([
      { block: 3, note: 'ok' },
    ]);
    expect(core.buildAutoSteps(undefined)).toEqual([]);
  });
});

describe('reading-core：地址', () => {
  it('isRestrictedUrl：浏览器内部页与扩展商店', () => {
    for (const u of [
      'chrome://settings',
      'CHROME://extensions',
      'edge://newtab',
      'brave://rewards',
      'about:blank',
      'chrome-extension://abc/page.html',
      'view-source:https://example.com',
      'devtools://devtools/bundled/inspector.html',
      'https://chromewebstore.google.com/detail/x',
      'https://chrome.google.com/webstore/category/extensions',
      'https://microsoftedge.microsoft.com/addons/detail/x',
      'chrome-error://chromewebdata/',
      'data:text/html,hi',
    ]) {
      expect(core.isRestrictedUrl(u), u).toBe(true);
    }
    for (const u of ['https://example.com', 'http://localhost:3000/a', 'file:///tmp/a.html', 'https://chrome.google.com/search', 'https://google.com', '', undefined]) {
      expect(core.isRestrictedUrl(u), String(u)).toBe(false);
    }
  });

  it('isHttpUrl：只认 http(s) 且有主机名', () => {
    expect(core.isHttpUrl('https://example.com/a?b=1&c=2')).toBe(true);
    expect(core.isHttpUrl(' http://127.0.0.1:8080 ')).toBe(true);
    for (const u of ['javascript:alert(1)', 'file:///etc/passwd', 'chrome://settings', 'example.com', 'ftp://x.y', '', 'https://', null, 3]) {
      expect(core.isHttpUrl(u), String(u)).toBe(false);
    }
  });
});

describe('reading-core：重连退避', () => {
  it('3 s 起、翻倍封顶 30 s；连上重置；4001 / 4003 → 60 s；4002 → 固定 15 s', () => {
    const waits: number[] = [];
    let delay = core.BACKOFF.initialMs;
    for (let i = 0; i < 7; i++) {
      const r = core.backoffAfterClose(delay, 1006);
      waits.push(r.waitMs);
      delay = r.nextDelayMs;
    }
    expect(waits).toEqual([3000, 6000, 12000, 24000, 30000, 30000, 30000]);
    expect(core.backoffAfterClose(core.BACKOFF.initialMs, 4001)).toEqual({ waitMs: 60000, nextDelayMs: 30000 });
    expect(core.backoffAfterClose(core.BACKOFF.initialMs, 4003)).toEqual({ waitMs: 60000, nextDelayMs: 30000 });
    expect(core.backoffAfterClose(24000, 4002)).toEqual({ waitMs: 15000, nextDelayMs: 15000 });
    expect(core.backoffAfterClose(15000, 4002)).toEqual({ waitMs: 15000, nextDelayMs: 15000 });
    // 被顶掉之后若是普通断线，从 15 s 接着翻倍
    expect(core.backoffAfterClose(15000, 1006)).toEqual({ waitMs: 15000, nextDelayMs: 30000 });
    // 基数异常时回到 3 s
    expect(core.backoffAfterClose(undefined, 1006).waitMs).toBe(3000);
    expect(core.backoffAfterClose(10, 1006).waitMs).toBe(3000);
    expect(core.backoffAfterClose(999999, undefined).waitMs).toBe(30000);
  });

  it('shouldAttempt：退避窗口', () => {
    expect(core.shouldAttempt(10000, 0, 3000)).toBe(true);
    expect(core.shouldAttempt(10000, 9000, 3000)).toBe(false);
    expect(core.shouldAttempt(12000, 9000, 3000)).toBe(true);
    expect(core.shouldAttempt(5, undefined, undefined)).toBe(true);
  });

  it('心跳 20 s、alarm 0.5 分钟、用户在场去抖 2 s', () => {
    expect(core.BACKOFF.pingMs).toBe(20000);
    expect(core.BACKOFF.keepaliveMinutes).toBe(0.5);
    expect(core.BACKOFF.userActivityDebounceMs).toBe(2000);
  });
});

describe('reading-core：文案', () => {
  it('pickLang：zh 开头为中文，其余英文', () => {
    expect(core.pickLang('zh-CN')).toBe('zh');
    expect(core.pickLang('ZH-tw')).toBe('zh');
    expect(core.pickLang('zh')).toBe('zh');
    expect(core.pickLang('en-US')).toBe('en');
    expect(core.pickLang('ja')).toBe('en');
    expect(core.pickLang(undefined)).toBe('en');
  });

  it('气泡文案表两种语言键一致；中文文案按约定', () => {
    expect(Object.keys(core.STRINGS.zh).sort()).toEqual(Object.keys(core.STRINGS.en).sort());
    for (const lang of ['zh', 'en']) for (const v of Object.values(core.STRINGS[lang])) expect(String(v).length).toBeGreaterThan(0);
    const zh = core.stringsFor('zh-CN');
    expect([zh.label, zh.prev, zh.next, zh.done, zh.end, zh.ack]).toEqual(['伴读', '上一步', '下一步', '完成', '结束', '知道了']);
    expect(core.stringsFor('en-GB').next).toBe('Next');
  });

  it('formatCounter：「2 / 5」', () => {
    expect(core.formatCounter(1, 5)).toBe('2 / 5');
    expect(core.formatCounter(0, 1)).toBe('1 / 1');
  });
});

// ─────────────────────────────────────────────────────────────
// 静态检查
// ─────────────────────────────────────────────────────────────

describe('扩展目录：静态检查', () => {
  const manifest = JSON.parse(read('manifest.json'));

  it('manifest：MV3、权限、后台模块、内容脚本顺序', () => {
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.name).toBe('CPM-o 浏览器伴读');
    expect(manifest.version).toBe('0.2.0');
    expect(manifest.description).toContain('127.0.0.1');
    expect(manifest.description).toContain('CPM-o Desktop');
    expect([...manifest.permissions].sort()).toEqual(['alarms', 'scripting', 'storage', 'tabs']);
    expect(manifest.host_permissions).toEqual(['<all_urls>']);
    expect(manifest.background).toEqual({ service_worker: 'background.js', type: 'module' });
    expect(manifest.content_scripts).toHaveLength(1);
    const cs = manifest.content_scripts[0];
    expect(cs.matches).toEqual(['<all_urls>']);
    expect(cs.js).toEqual(['reading-core.js', 'content.js']);
    expect(cs.css).toEqual(['content.css']);
    expect(cs.run_at).toBe('document_idle');
    expect(typeof manifest.action.default_title).toBe('string');
  });

  it('manifest 引用的文件 + background 的静态 import 恰好就是目录里的全部文件', () => {
    const bg = read('background.js');
    const imports = [...bg.matchAll(/^import\s+(?:[^'"]*\s+from\s+)?['"]\.\/([^'"]+)['"];?$/gm)].map((m) => m[1]);
    expect(imports.sort()).toEqual(['config.js', 'reading-core.js']);
    const referenced = new Set<string>([
      'manifest.json',
      manifest.background.service_worker,
      ...manifest.content_scripts.flatMap((c: Any) => [...c.js, ...c.css]),
      ...imports,
    ]);
    const onDisk = fs.readdirSync(EXT_DIR).filter((f) => fs.statSync(path.join(EXT_DIR, f)).isFile());
    expect([...referenced].sort()).toEqual(onDisk.sort());
  });

  it('background 注入的文件与 manifest 内容脚本一致', () => {
    const bg = read('background.js');
    const files = JSON.parse(bg.match(/const CONTENT_FILES = (\[[^\]]*\]);/)![1]!.replace(/'/g, '"'));
    const css = JSON.parse(bg.match(/const CSS_FILES = (\[[^\]]*\]);/)![1]!.replace(/'/g, '"'));
    expect(files).toEqual(manifest.content_scripts[0].js);
    expect(css).toEqual(manifest.content_scripts[0].css);
  });

  it('config.js 是占位形状：恰好两个导出，端口 = 协议缺省端口、令牌为空', () => {
    const src = read('config.js');
    const port = src.match(/^export const BRIDGE_PORT = (\d+);$/m);
    const token = src.match(/^export const BRIDGE_TOKEN = '([^'\\\n]*)';$/m);
    expect(port).not.toBeNull();
    expect(token).not.toBeNull();
    expect(Number(port![1])).toBe(READING_COMPANION_DEFAULT_PORT);
    expect(token![1]).toBe('');
    expect(src.match(/^export /gm)).toHaveLength(2);
  });

  it('content.js 不碰 innerHTML / outerHTML / insertAdjacentHTML / document.write', () => {
    const src = read('content.js');
    expect(src).not.toMatch(/\.innerHTML\s*\+?=/);
    expect(src).not.toMatch(/innerHTML\s*\+?=\s*`[^`]*\$\{/);
    expect(src).not.toMatch(/\.outerHTML\s*\+?=/);
    expect(src).not.toMatch(/insertAdjacentHTML\s*\(/);
    expect(src).not.toMatch(/document\.write/);
    expect(src).toMatch(/window\.__cpmoReadingInstalled/);
  });

  it('content.js 的类名全部带 __cpmo- 前缀', () => {
    const src = read('content.js');
    const cls = src.match(/const CLS = \{([\s\S]*?)\};/)![1]!;
    const values = [...cls.matchAll(/:\s*'([^']+)'/g)].map((m) => m[1]!);
    expect(values.length).toBeGreaterThan(5);
    for (const v of values) expect(v.startsWith('__cpmo-'), v).toBe(true);
  });

  it('content.css：每条规则都限定在 __cpmo- 类上，关键帧名带前缀，括号配平', () => {
    const css = read('content.css').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(css.split('{').length).toBe(css.split('}').length);
    const keyframes = [...css.matchAll(/@keyframes\s+([\w-]+)/g)].map((m) => m[1]!);
    expect(keyframes.length).toBeGreaterThan(0);
    for (const k of keyframes) expect(k.startsWith('__cpmo-')).toBe(true);
    const withoutKeyframes = css.replace(/@keyframes[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, '');
    const selectors = [...withoutKeyframes.matchAll(/([^{};]+)\{/g)].map((m) => m[1]!.trim()).filter((s) => s && !s.startsWith('@'));
    expect(selectors.length).toBeGreaterThan(10);
    for (const group of selectors) for (const sel of group.split(',')) expect(sel.trim(), sel).toMatch(/^\.__cpmo-/);
    expect(css).toMatch(/prefers-reduced-motion:\s*reduce/);
    expect(css).toMatch(/prefers-color-scheme:\s*dark/);
    expect(css).toMatch(/max-width:\s*min\(360px/);
    expect(css).toMatch(/z-index:\s*2147483647/);
  });

  it('每个文件语法正确（经典脚本走 vm.Script，ES 模块走 node --check）', () => {
    for (const f of ['reading-core.js', 'content.js']) expect(() => new vm.Script(read(f), { filename: f })).not.toThrow();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmo-ext-check-'));
    tmpDirs.push(dir);
    const vmAny = vm as Any;
    for (const f of ['background.js', 'config.js']) {
      if (typeof vmAny.SourceTextModule === 'function') {
        expect(() => new vmAny.SourceTextModule(read(f), { identifier: f })).not.toThrow();
        continue;
      }
      const copy = path.join(dir, f.replace(/\.js$/, '.mjs'));
      fs.writeFileSync(copy, read(f));
      const r = spawnSync(process.execPath, ['--check', copy], { encoding: 'utf8' });
      expect(r.status, `${f}: ${r.stderr}`).toBe(0);
    }
  });
});

// ─────────────────────────────────────────────────────────────
// content.js：假 DOM
// ─────────────────────────────────────────────────────────────

/** 只支持本扩展用到的选择器子集：标签、.类、[属性]、[属性="值"]、逗号并列；带组合符 / 伪类 / *= 的一律不匹配。 */
function matchesCompound(el: FakeElement, sel: string): boolean {
  const s = sel.trim();
  if (!s || /[\s>~+:*]|\*=/.test(s.replace(/\[[^\]]*\]/g, (m) => (m.includes('*=') ? '*' : '[]')))) return false;
  const m = s.match(/^([a-zA-Z][\w-]*)?((?:\.[\w-]+)*)((?:\[[^\]]+\])*)$/);
  if (!m) return false;
  const [, tag, classes, attrs] = m;
  if (tag && el.tagName !== tag.toUpperCase()) return false;
  const own = el.className.split(/\s+/).filter(Boolean);
  for (const c of (classes || '').split('.').filter(Boolean)) if (!own.includes(c)) return false;
  for (const a of (attrs || '').match(/\[[^\]]+\]/g) || []) {
    const am = a.match(/^\[([\w-]+)(?:="([^"]*)")?\]$/);
    if (!am) return false;
    const v = el.getAttribute(am[1]!);
    if (v === null) return false;
    if (am[2] !== undefined && v !== am[2]) return false;
  }
  return true;
}

function matches(el: FakeElement, selector: string): boolean {
  return selector.split(',').some((s) => matchesCompound(el, s));
}

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
}

class FakeElement {
  static docRoot: FakeElement | null = null;
  tagName: string;
  attrs = new Map<string, string>();
  children: FakeElement[] = [];
  parent: FakeElement | null = null;
  listeners = new Map<string, Array<(e: Any) => void>>();
  style: Record<string, string> = {};
  ownText = '';
  rect: Rect = { left: 10, top: 100, width: 600, height: 120, right: 610, bottom: 220 };
  value = '';
  disabled = false;
  type = '';
  title = '';
  events: string[] = [];
  clicks = 0;
  scrolls = 0;
  scrollCalls: Array<{ block: string; marginTop: string | undefined }> = [];
  classList: { add(c: string): void; remove(c: string): void; contains(c: string): boolean };

  constructor(tag: string, text = '', attrs: Record<string, string> = {}) {
    this.tagName = tag.toUpperCase();
    this.ownText = text;
    for (const [k, v] of Object.entries(attrs)) this.attrs.set(k, v);
    const self = this;
    this.classList = {
      add(c) {
        const set = new Set(self.className.split(/\s+/).filter(Boolean));
        set.add(c);
        self.className = [...set].join(' ');
      },
      remove(c) {
        self.className = self.className
          .split(/\s+/)
          .filter((x) => x && x !== c)
          .join(' ');
      },
      contains(c) {
        return self.className.split(/\s+/).includes(c);
      },
    };
  }
  get className(): string {
    return this.attrs.get('class') ?? '';
  }
  set className(v: string) {
    this.attrs.set('class', v);
  }
  setAttribute(k: string, v: unknown): void {
    this.attrs.set(k, String(v));
  }
  getAttribute(k: string): string | null {
    return this.attrs.has(k) ? this.attrs.get(k)! : null;
  }
  appendChild(e: FakeElement): FakeElement {
    e.remove();
    e.parent = this;
    this.children.push(e);
    return e;
  }
  append(...els: FakeElement[]): void {
    for (const e of els) this.appendChild(e);
  }
  replaceChildren(...els: FakeElement[]): void {
    for (const c of this.children) c.parent = null;
    this.children = [];
    this.append(...els);
  }
  remove(): void {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }
  get isConnected(): boolean {
    let n: FakeElement = this;
    while (n.parent) n = n.parent;
    return n === FakeElement.docRoot;
  }
  get parentElement(): FakeElement | null {
    return this.parent;
  }
  addEventListener(type: string, fn: (e: Any) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  removeEventListener(type: string, fn: (e: Any) => void): void {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((f) => f !== fn),
    );
  }
  fire(type: string, ev: Any): void {
    for (const f of this.listeners.get(type) ?? []) f(ev);
  }
  get textContent(): string {
    return this.ownText + this.children.map((c) => c.textContent).join(' ');
  }
  set textContent(v: string) {
    for (const c of this.children) c.parent = null;
    this.children = [];
    this.ownText = String(v);
  }
  get innerText(): string {
    return this.textContent;
  }
  set innerHTML(_v: string) {
    throw new Error('innerHTML must not be used');
  }
  get innerHTML(): string {
    throw new Error('innerHTML must not be used');
  }
  getBoundingClientRect(): Rect {
    return this.rect;
  }
  get offsetWidth(): number {
    return 300;
  }
  get offsetHeight(): number {
    return 100;
  }
  get labels(): FakeElement[] {
    return [];
  }
  get isContentEditable(): boolean {
    return false;
  }
  closest(sel: string): FakeElement | null {
    let n: FakeElement | null = this;
    while (n) {
      if (matches(n, sel)) return n;
      n = n.parent;
    }
    return null;
  }
  querySelectorAll(sel: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (n: FakeElement): void => {
      for (const c of n.children) {
        if (matches(c, sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel: string): FakeElement | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
  scrollIntoView(opts?: { block?: string }): void {
    this.scrolls += 1;
    this.scrollCalls.push({ block: opts?.block ?? '', marginTop: this.style.scrollMarginTop });
  }
  removeAttribute(k: string): void {
    this.attrs.delete(k);
  }
  click(): void {
    this.clicks += 1;
    this.events.push('click');
  }
  dispatchEvent(e: { type: string }): boolean {
    this.events.push(e.type);
    return true;
  }
  focus(): void {}
  insertAdjacentElement(pos: string, el: FakeElement): FakeElement {
    if (pos !== 'afterend' || !this.parent) throw new Error(`unsupported ${pos}`);
    el.remove();
    const p = this.parent;
    p.children.splice(p.children.indexOf(this) + 1, 0, el);
    el.parent = p;
    return el;
  }
}

class FakeEvent {
  type: string;
  init: Any;
  constructor(type: string, init?: Any) {
    this.type = type;
    this.init = init;
  }
}

interface ContentEnv {
  sandbox: Any;
  doc: Any;
  html: FakeElement;
  body: FakeElement;
  emitted: Any[];
  listeners: Array<(msg: Any, sender: Any, send: (r: Any) => void) => boolean | void>;
  runtime: Any;
  send(action: string, args?: Any): Any;
  run(): void;
}

function buildPage(): { html: FakeElement; body: FakeElement; byKey: Record<string, FakeElement> } {
  const html = new FakeElement('html', '', { lang: 'zh-CN' });
  const body = new FakeElement('body');
  html.appendChild(body);
  const main = new FakeElement('main');
  body.appendChild(main);
  const intro = new FakeElement('section');
  const h2 = new FakeElement('h2', '产品介绍');
  const p1 = new FakeElement('p', '第一段：这是一段足够长的正文内容，用来测试段落读取。');
  const p2 = new FakeElement('p', 'Second paragraph has plenty of words for the reader.');
  intro.append(h2, p1, p2);
  const pricing = new FakeElement('section');
  const h3 = new FakeElement('h3', '价格');
  const p3 = new FakeElement('p', '价格段落：基础版免费，专业版每月九十九元，团队版另议。');
  const short = new FakeElement('p', '太短');
  pricing.append(h3, p3, short);
  const input = new FakeElement('input', '', { type: 'text', placeholder: '搜索' });
  const btn = new FakeElement('button', '提交');
  main.append(intro, pricing, input, btn);
  FakeElement.docRoot = html;
  return { html, body, byKey: { main, intro, h2, p1, p2, pricing, h3, p3, short, input, btn } };
}

function makeContentEnv(): ContentEnv & { byKey: Record<string, FakeElement> } {
  const { html, body, byKey } = buildPage();
  const emitted: Any[] = [];
  const listeners: ContentEnv['listeners'] = [];
  const runtime: Any = {
    id: 'ext-id',
    onMessage: {
      addListener: (f: Any) => listeners.push(f),
      removeListener: (f: Any) => {
        const i = listeners.indexOf(f);
        if (i >= 0) listeners.splice(i, 1);
      },
    },
    sendMessage: (msg: Any) => {
      emitted.push(JSON.parse(JSON.stringify(msg)));
      return Promise.resolve();
    },
  };
  const doc = {
    title: '测试页面',
    documentElement: Object.assign(html, { clientWidth: 1200 }),
    body,
    createElement: (tag: string) => new FakeElement(tag),
    querySelectorAll: (sel: string) => html.querySelectorAll(sel),
    querySelector: (sel: string) => html.querySelector(sel),
  };
  const sandbox: Any = {
    document: doc,
    navigator: { language: 'zh-CN', userAgent: 'test-ua' },
    location: { href: 'https://example.com/page' },
    chrome: { runtime },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: () => 0,
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    innerHeight: 800,
    innerWidth: 1200,
    Element: FakeElement,
    HTMLInputElement: class {},
    HTMLTextAreaElement: class {},
    HTMLSelectElement: class {},
    Event: FakeEvent,
    InputEvent: FakeEvent,
    MouseEvent: FakeEvent,
    PointerEvent: FakeEvent,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  new vm.Script(read('reading-core.js'), { filename: 'reading-core.js' }).runInContext(sandbox);
  const contentScript = new vm.Script(read('content.js'), { filename: 'content.js' });
  const env = {
    sandbox,
    doc,
    html,
    body,
    byKey,
    emitted,
    listeners,
    runtime,
    run: () => contentScript.runInContext(sandbox),
    send(action: string, args: Any = {}) {
      let out: Any;
      const listener = listeners[listeners.length - 1];
      if (!listener) throw new Error('no listener');
      listener({ action, args }, { id: 'ext-id' }, (r: Any) => {
        out = r;
      });
      return JSON.parse(JSON.stringify(out));
    },
  };
  env.run();
  return env;
}

function uiRoot(env: ContentEnv): FakeElement | null {
  return env.html.children.find((c) => c.classList.contains('__cpmo-root')) ?? null;
}

function clickBubble(env: ContentEnv, act: string): void {
  const root = uiRoot(env);
  if (!root) throw new Error('no bubble');
  const bubble = root.querySelector('.__cpmo-bubble')!;
  const btn = bubble.querySelector(`button[data-cpmo-act="${act}"]`);
  if (!btn) throw new Error(`no button ${act}`);
  bubble.fire('click', { target: btn, stopPropagation() {} });
}

function buttons(env: ContentEnv): Array<{ act: string | null; text: string; cls: string }> {
  const root = uiRoot(env)!;
  return root.querySelector('.__cpmo-actions')!.children.map((b) => ({ act: b.getAttribute('data-cpmo-act'), text: b.textContent, cls: b.className }));
}

describe('content.js（假 DOM）', () => {
  let env: ReturnType<typeof makeContentEnv>;
  beforeEach(() => {
    env = makeContentEnv();
  });

  it('注册一个消息监听；同一实例重复注入不重复装；旧实例失效后拆掉重装', () => {
    expect(env.listeners).toHaveLength(1);
    env.run();
    expect(env.listeners).toHaveLength(1);
    const old = env.listeners[0];
    env.runtime.id = undefined; // 扩展被重新加载：旧实例失效
    env.run();
    env.runtime.id = 'ext-id';
    expect(env.listeners).toHaveLength(1);
    expect(env.listeners[0]).not.toBe(old);
  });

  it('扩展被重新加载后的孤儿实例：有界面时 400 ms 自检，发现失效即拆掉遮罩 / 气泡并摘掉监听；点孤儿气泡也只收界面不发事件', () => {
    const ticks: Array<() => void> = [];
    env.sandbox.setInterval = (fn: () => void) => {
      ticks.push(fn);
      return ticks.length;
    };
    env.send('highlight', { block: env.send('page_read').blocks[0].block, note: '讲解' });
    expect(uiRoot(env)).not.toBeNull();
    expect(ticks).toHaveLength(1);
    ticks[0]!(); // 还活着：只是重新定位
    expect(uiRoot(env)).not.toBeNull();
    expect(env.listeners).toHaveLength(1);
    env.runtime.id = undefined; // 扩展被重新加载：新实例可能在另一个隔离世界，拆不到这里
    ticks[0]!();
    expect(uiRoot(env)).toBeNull();
    expect(env.listeners).toHaveLength(0);
    expect(env.emitted).toEqual([]);

    // 孤儿气泡被用户点到：收界面、不发事件
    const fresh = makeContentEnv();
    fresh.send('highlight', { block: fresh.send('page_read').blocks[0].block, note: '讲解' });
    fresh.runtime.id = undefined;
    clickBubble(fresh, 'ack');
    expect(uiRoot(fresh)).toBeNull();
    expect(fresh.emitted).toEqual([]);
  });

  it('没先注入 reading-core.js 时什么也不做', () => {
    const sandbox: Any = { chrome: { runtime: { id: 'x', onMessage: { addListener: () => { throw new Error('should not install'); } } } } };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    expect(() => new vm.Script(read('content.js')).runInContext(sandbox)).not.toThrow();
  });

  it('未知命令 / 非本扩展消息', () => {
    expect(env.send('explode')).toEqual({ error: { code: 'unknown_action', message: 'action=explode' } });
    let called = false;
    const r = env.listeners[0]!({ action: 'page_read', args: {} }, { id: 'other-ext' }, () => {
      called = true;
    });
    expect(r).toBe(false);
    expect(called).toBe(false);
  });

  it('page_read：模块编号、标题、正文开头、段落数、语言；interactive 不读输入框的值', () => {
    env.byKey.input!.value = 'secret-password';
    const r = env.send('page_read', { interactive: true });
    expect(r.title).toBe('测试页面');
    expect(r.url).toBe('https://example.com/page');
    expect(r.lang).toBe('zh-CN');
    expect(r.blocks).toHaveLength(2);
    expect(r.blocks[0]).toMatchObject({ heading: '产品介绍' });
    expect(Number.isInteger(r.blocks[0].block)).toBe(true);
    expect(env.byKey.intro!.getAttribute('data-cpmo-block')).toBe(String(r.blocks[0].block));
    for (const b of r.blocks) expect(Array.from(b.text).length).toBeLessThanOrEqual(80);
    // h2 + p1 + p2 + h3 + p3（「太短」不足 20 字被跳过）
    expect(r.paragraphs).toBe(5);
    const input = r.interactive.find((c: Any) => c.tag === 'input');
    expect(input).toMatchObject({ type: 'text', text: '搜索' });
    expect(JSON.stringify(r)).not.toContain('secret-password');
    expect(r.interactive.find((c: Any) => c.tag === 'button')).toMatchObject({ text: '提交' });
    // 不带 interactive 不返回控件
    expect(env.send('page_read', {}).interactive).toBeUndefined();
  });

  it('编号稳定：再读一次、换个命令读，同一元素编号不变；共用一个编号空间', () => {
    const a = env.send('page_read', { interactive: true });
    const s = env.send('section_read', {});
    const b = env.send('page_read', { interactive: true });
    expect(b.blocks.map((x: Any) => x.block)).toEqual(a.blocks.map((x: Any) => x.block));
    const ids = [...a.blocks, ...a.interactive, ...s.items].map((x: Any) => x.block);
    expect(new Set(ids).size).toBe(ids.length);
    expect(env.send('section_read', {}).items.map((x: Any) => x.block)).toEqual(s.items.map((x: Any) => x.block));
  });

  it('section_read：缺省正文主区、分页、short_page、full、按容器读、坏参数', () => {
    const all = env.send('section_read', {});
    expect(all).toMatchObject({ offset: 0, total: 5, note: 'short_page' });
    expect(all.root).toBeUndefined();
    expect(all.items.map((x: Any) => x.tag)).toEqual(['h2', 'p', 'p', 'h3', 'p']);
    for (const it of all.items) expect(Array.from(it.text).length).toBeLessThanOrEqual(90);
    const page = env.send('section_read', { offset: 1, limit: 2 });
    expect(page.items.map((x: Any) => x.block)).toEqual(all.items.slice(1, 3).map((x: Any) => x.block));
    expect(page.offset).toBe(1);
    const blocks = env.send('page_read', {}).blocks;
    const pricing = blocks.find((b: Any) => b.heading === '价格').block;
    const scoped = env.send('section_read', { block: pricing, full: true });
    expect(scoped).toMatchObject({ root: pricing, total: 2, offset: 0 });
    expect(scoped.note).toBeUndefined();
    expect(env.send('section_read', { block: 'div > p' })).toEqual({ error: { code: 'bad_args', message: 'arg=block' } });
    const missing = env.send('section_read', { block: 999 });
    expect(missing.error.code).toBe('block_not_found');
    expect(missing.error.message).toMatch(/^block=999 candidates=\d+(,\d+)*$/);
  });

  it('highlight：按编号框住 + 气泡（只有「知道了」）；讲解词只当文本；用户点「知道了」才发 highlight_ack', () => {
    const p = env.send('section_read', {}).items[1];
    const r = env.send('highlight', { block: p.block, note: '<img src=x onerror=alert(1)>' });
    expect(r).toEqual({ block: p.block });
    const root = uiRoot(env)!;
    expect(root).not.toBeNull();
    expect(root.querySelector('.__cpmo-note')!.textContent).toBe('<img src=x onerror=alert(1)>');
    expect(root.querySelector('.__cpmo-label')!.textContent).toBe('伴读');
    expect(root.querySelector('.__cpmo-counter')!.textContent).toBe('');
    expect(buttons(env)).toEqual([{ act: 'ack', text: '知道了', cls: '__cpmo-btn __cpmo-btn-primary' }]);
    expect(env.send('tour_state')).toEqual({ active: false });
    expect(env.emitted).toEqual([]);
    clickBubble(env, 'ack');
    expect(env.emitted).toEqual([{ type: 'event', name: 'highlight_ack', data: {} }]);
    expect(uiRoot(env)).toBeNull();
  });

  it('highlight 滚动给气泡留位：已在视口里且气泡放得下不滚；框和气泡合起来放得进一屏但气泡没地方时整体居中，页面元素样式原样恢复', () => {
    const { p1, p3 } = env.byKey;
    // 缺省矩形（top 100 / 高 120，视口 800）：气泡放得下框下方，不滚
    env.send('highlight', { block: env.send('section_read').items.find((i: Any) => i.text.startsWith('第一段')).block, note: 'a' });
    expect(p1!.scrolls).toBe(0);
    // 框占了大半屏、上下都放不下气泡（100 + 124 > 100；700 + 124 > 800）：按 scroll-margin 把「气泡 + 框」居中
    p3!.rect = { left: 10, top: 100, width: 600, height: 600, right: 610, bottom: 700 };
    const id = env.send('section_read').items.find((i: Any) => i.text.startsWith('价格段落')).block;
    env.send('highlight', { block: id, note: 'b' });
    expect(p3!.scrollCalls).toEqual([{ block: 'start', marginTop: `${(800 - 600 - 124) / 2 + 124}px` }]);
    expect(p3!.getAttribute('style')).toBeNull(); // 原来没有 style 属性：恢复成没有
  });

  it('highlight：文字兜底、缺讲解词用标题、坏参数、找不到', () => {
    const r = env.send('highlight', { text: '专业版每月九十九元' });
    expect(env.byKey.p3!.getAttribute('data-cpmo-block')).toBe(String(r.block));
    expect(uiRoot(env)!.querySelector('.__cpmo-note')!.textContent.startsWith('价格段落')).toBe(true);
    expect(env.send('highlight', {})).toEqual({ error: { code: 'bad_args', message: 'arg=block' } });
    expect(env.send('highlight', { block: -2, note: 'x' })).toEqual({ error: { code: 'bad_args', message: 'arg=block' } });
    expect(env.send('highlight', { block: 4242, note: 'x' })).toEqual({ error: { code: 'block_not_found', message: 'block=4242' } });
    expect(env.send('highlight', { text: '页面上没有这句话' })).toEqual({ error: { code: 'block_not_found', message: 'by=text' } });
    expect(env.send('highlight_clear')).toEqual({ ok: true });
    expect(uiRoot(env)).toBeNull();
  });

  it('tour：模型翻页不发事件；用户点「下一步」发 tour_step，最后一步点「完成」发 tour_end', () => {
    const items = env.send('section_read', {}).items;
    const [a, b, c] = [items[1], items[2], items[4]];
    const start = env.send('tour', { steps: [{ block: a.block, note: '第一步' }, { block: b.block }, { block: c.block, note: '第三步' }] });
    expect(start).toEqual({ active: true, index: 0, total: 3, block: a.block, note: '第一步' });
    expect(uiRoot(env)!.querySelector('.__cpmo-counter')!.textContent).toBe('1 / 3');
    expect(buttons(env).map((x) => x.act)).toEqual(['end', 'next']);
    expect(buttons(env).map((x) => x.text)).toEqual(['结束', '下一步']);

    expect(uiRoot(env)!.classList.contains('__cpmo-moving')).toBe(false); // 首次出现不带过渡
    // 模型驱动：不回发
    const moved = env.send('tour_control', { action: 'next' });
    expect(uiRoot(env)!.classList.contains('__cpmo-moving')).toBe(true); // 换目标时滑过去
    expect(moved).toMatchObject({ active: true, index: 1, total: 3, block: b.block });
    expect(moved.note.startsWith('Second paragraph')).toBe(true); // 缺讲解词 = 正文开头
    expect(env.send('tour_control', { action: 'goto', index: 2 })).toMatchObject({ index: 2, note: '第三步' });
    expect(env.send('tour_control', { action: 'next' })).toMatchObject({ index: 2 }); // 到头停住
    expect(buttons(env).map((x) => x.text)).toEqual(['结束', '上一步', '完成']);
    expect(env.send('tour_state')).toMatchObject({ active: true, index: 2, total: 3 });
    expect(env.emitted).toEqual([]);

    // 用户：上一步 → tour_step；最后一步「完成」→ tour_end
    clickBubble(env, 'prev');
    expect(env.emitted).toEqual([{ type: 'event', name: 'tour_step', data: { index: 1, total: 3, block: b.block, note: moved.note } }]);
    clickBubble(env, 'next');
    clickBubble(env, 'next');
    expect(env.emitted.map((e) => e.name)).toEqual(['tour_step', 'tour_step', 'tour_end']);
    expect(env.emitted[2]).toEqual({ type: 'event', name: 'tour_end', data: {} });
    expect(uiRoot(env)).toBeNull();
    expect(env.send('tour_state')).toEqual({ active: false });
    expect(env.send('tour_control', { action: 'next' })).toEqual({ error: { code: 'no_tour', message: '' } });
  });

  it('tour：用户点「结束」发 tour_end；模型 end 不发事件', () => {
    const items = env.send('section_read', {}).items;
    env.send('tour', { steps: [{ block: items[1].block }, { block: items[2].block }], start: 1 });
    expect(env.send('tour_state')).toMatchObject({ index: 1 });
    clickBubble(env, 'end');
    expect(env.emitted).toEqual([{ type: 'event', name: 'tour_end', data: {} }]);
    env.emitted.length = 0;
    env.send('tour', { steps: [{ block: items[1].block }] });
    expect(env.send('tour_control', { action: 'end' })).toEqual({ active: false, ended: true });
    expect(env.emitted).toEqual([]);
  });

  it('tour：空步骤 = 用页面模块自动排步；坏参数；目标缺失', () => {
    const auto = env.send('tour', { steps: [] });
    expect(auto).toMatchObject({ active: true, index: 0, total: 2, note: '产品介绍' });
    expect(env.send('tour', { steps: 'abc' })).toEqual({ error: { code: 'bad_args', message: 'arg=steps' } });
    expect(env.send('tour', { steps: [{ note: 'x' }] })).toEqual({ error: { code: 'bad_args', message: 'arg=steps[0]' } });
    expect(env.send('tour', { steps: [{ block: 1 }, { block: 9999 }] })).toEqual({ error: { code: 'block_not_found', message: 'steps=1' } });
    expect(env.send('tour_control', { action: 'fly' })).toEqual({ error: { code: 'bad_args', message: 'arg=action' } });
  });

  it('translate_apply / translate_clear：译文插在原文后面、只当文本、重复应用替换', () => {
    const items = env.send('section_read', {}).items;
    const p1 = items[1];
    const r = env.send('translate_apply', {
      items: [
        { block: p1.block, translation: 'First: <b>bold</b>' },
        { block: 99999, translation: 'nowhere' },
        { block: 'x', translation: 'bad' },
        { block: items[2].block, translation: '   ' },
        null,
      ],
    });
    expect(r).toEqual({ applied: 1 });
    const parent = env.byKey.intro!;
    const idx = parent.children.indexOf(env.byKey.p1!);
    const trans = parent.children[idx + 1]!;
    expect(trans.className).toBe('__cpmo-trans');
    expect(trans.textContent).toBe('First: <b>bold</b>');
    expect(env.send('translate_apply', { items: [{ block: p1.block, translation: '第二版' }] })).toEqual({ applied: 1 });
    expect(env.doc.querySelectorAll('.__cpmo-trans').map((n: FakeElement) => n.textContent)).toEqual(['第二版']);
    // 译文不算段落
    expect(env.send('section_read', {}).total).toBe(5);
    expect(env.send('translate_apply', { items: 'nope' })).toEqual({ error: { code: 'bad_args', message: 'arg=items' } });
    expect(env.send('translate_clear')).toEqual({ removed: 1 });
    expect(env.doc.querySelectorAll('.__cpmo-trans')).toHaveLength(0);
  });

  it('act：click 派发按下 / 抬起再点击；fill 写值并派发 input / change；scroll_to；坏参数', () => {
    const ctl = env.send('page_read', { interactive: true }).interactive;
    const btn = ctl.find((c: Any) => c.tag === 'button');
    const input = ctl.find((c: Any) => c.tag === 'input');
    expect(env.send('act', { action: 'click', block: btn.block })).toEqual({ done: 'click', block: btn.block });
    expect(env.byKey.btn!.clicks).toBe(1);
    expect(env.byKey.btn!.events).toEqual(['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']);
    expect(env.send('act', { action: 'fill', block: input.block, value: 'hello' })).toEqual({ done: 'fill', block: input.block });
    expect(env.byKey.input!.value).toBe('hello');
    expect(env.byKey.input!.events).toEqual(['input', 'change']);
    expect(env.send('act', { action: 'fill', text: '搜索', value: 42 })).toEqual({ done: 'fill', block: input.block });
    expect(env.byKey.input!.value).toBe('42');
    const scrollsBefore = env.byKey.btn!.scrolls;
    expect(env.send('act', { action: 'scroll_to', block: btn.block })).toEqual({ done: 'scroll_to', block: btn.block });
    expect(env.byKey.btn!.scrolls).toBe(scrollsBefore + 1);
    expect(env.send('act', { action: 'hover', block: btn.block })).toEqual({ error: { code: 'bad_args', message: 'arg=action' } });
    expect(env.send('act', { action: 'click' })).toEqual({ error: { code: 'bad_args', message: 'arg=block' } });
    expect(env.send('act', { action: 'click', block: 77777 })).toEqual({ error: { code: 'block_not_found', message: 'block=77777' } });
    const p = env.send('section_read', {}).items[1];
    expect(env.send('act', { action: 'fill', block: p.block, value: 'x' })).toEqual({ error: { code: 'bad_args', message: 'arg=block not_fillable' } });
  });

  it('运行时异常落 script_error', () => {
    env.doc.querySelectorAll = () => {
      throw new Error('dom exploded');
    };
    expect(env.send('page_read', {})).toEqual({ error: { code: 'script_error', message: 'dom exploded' } });
  });
});

// ─────────────────────────────────────────────────────────────
// background.js：假 chrome + 假 WebSocket
// ─────────────────────────────────────────────────────────────

class FakeWS {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeWS[] = [];
  url: string;
  readyState = FakeWS.CONNECTING;
  sent: Any[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(url: string) {
    this.url = url;
    FakeWS.instances.push(this);
  }
  send(s: string): void {
    this.sent.push(JSON.parse(s));
  }
  open(): void {
    this.readyState = FakeWS.OPEN;
    this.onopen?.();
  }
  message(obj: unknown): void {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
  close(code: number): void {
    this.readyState = FakeWS.CLOSED;
    this.onclose?.({ code });
  }
}

interface Tab {
  id: number;
  url: string;
  title?: string;
  active?: boolean;
  windowId?: number;
}

function makeBackgroundEnv(opts: { token: string; tabs?: Tab[]; activeTabId?: number | null; content?: (tabId: number, payload: Any) => Any }) {
  FakeWS.instances = [];
  const listeners: Record<string, Array<(...a: Any[]) => Any>> = {};
  const ev = (name: string) => ({ addListener: (f: Any) => (listeners[name] ??= []).push(f) });
  const badge = { text: '', color: '', title: '' };
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const intervals: number[] = [];
  const injected: Any[] = [];
  const updated: Any[] = [];
  const session: Record<string, unknown> = {};
  let tabs = opts.tabs ?? [];
  const state = { activeTabId: opts.activeTabId ?? null, sendFails: 0 };
  const chrome: Any = {
    runtime: { id: 'ext-id', getManifest: () => ({ version: '0.2.0' }), onMessage: ev('onMessage'), onStartup: ev('onStartup'), onInstalled: ev('onInstalled') },
    action: {
      setBadgeText: async ({ text }: Any) => void (badge.text = text),
      setBadgeBackgroundColor: async ({ color }: Any) => void (badge.color = color),
      setTitle: async ({ title }: Any) => void (badge.title = title),
    },
    tabs: {
      query: async (q: Any) => {
        if (q.active) return tabs.filter((t) => t.id === state.activeTabId);
        return tabs;
      },
      sendMessage: async (tabId: number, payload: Any) => {
        if (state.sendFails > 0) {
          state.sendFails -= 1;
          throw new Error('Could not establish connection. Receiving end does not exist.');
        }
        return opts.content ? opts.content(tabId, payload) : { ok: true };
      },
      update: async (id: number, props: Any) => {
        const t = tabs.find((x) => x.id === id);
        if (!t) throw new Error(`No tab with id: ${id}`);
        updated.push({ id, props });
        return { ...t, windowId: 1 };
      },
      create: async ({ url }: Any) => ({ id: 99, url }),
      onUpdated: ev('onUpdated'),
      onRemoved: ev('onRemoved'),
      onActivated: ev('onActivated'),
    },
    windows: { WINDOW_ID_NONE: -1, getLastFocused: async () => ({ id: 1 }), update: async () => ({}), onFocusChanged: ev('onFocusChanged') },
    scripting: {
      executeScript: async (o: Any) => void injected.push({ js: o.files }),
      insertCSS: async (o: Any) => void injected.push({ css: o.files }),
    },
    storage: {
      session: {
        get: async (k: string) => ({ [k]: session[k] }),
        set: async (o: Record<string, unknown>) => void Object.assign(session, o),
      },
    },
    alarms: { create: async () => {}, onAlarm: ev('onAlarm') },
  };
  const sandbox: Any = {
    chrome,
    navigator: { language: 'zh-CN', userAgent: 'test-ua' },
    WebSocket: FakeWS,
    __cpmoReadingCore: core,
    setTimeout: (fn: () => void, ms: number) => {
      timers.push({ fn, ms, cleared: false });
      return timers.length;
    },
    clearTimeout: (id: number) => {
      if (timers[id - 1]) timers[id - 1]!.cleared = true;
    },
    setInterval: (_fn: () => void, ms: number) => {
      intervals.push(ms);
      return 1000 + intervals.length;
    },
    clearInterval: () => {},
    console,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const src = read('background.js')
    .replace(
      /^import \{ BRIDGE_PORT, BRIDGE_TOKEN \} from '\.\/config\.js';$/m,
      `const BRIDGE_PORT = ${READING_COMPANION_DEFAULT_PORT}; const BRIDGE_TOKEN = ${JSON.stringify(opts.token)};`,
    )
    .replace(/^import '\.\/reading-core\.js';$/m, '');
  expect(src).not.toMatch(/^import /m);
  new vm.Script(src, { filename: 'background.js' }).runInContext(sandbox);
  return {
    badge,
    timers,
    intervals,
    injected,
    updated,
    session,
    state,
    listeners,
    setTabs: (t: Tab[]) => {
      tabs = t;
    },
    get ws(): FakeWS | undefined {
      return FakeWS.instances[FakeWS.instances.length - 1];
    },
    /** 发命令并等结果帧。 */
    async cmd(id: number, action: string, args: Any = {}) {
      const ws = FakeWS.instances[FakeWS.instances.length - 1]!;
      ws.message({ type: 'cmd', id, action, args });
      await settle();
      return ws.sent.find((f) => f.type === 'result' && f.id === id);
    },
    contentEvent(msg: Any, sender: Any = { id: 'ext-id', tab: { id: 5 } }) {
      for (const f of listeners.onMessage ?? []) f(msg, sender, () => {});
    },
  };
}

describe('background.js（假 chrome / WebSocket）', () => {
  it('占位配置（令牌为空）：不连接，角标「!」并提示去导出', () => {
    const env = makeBackgroundEnv({ token: '' });
    expect(FakeWS.instances).toHaveLength(0);
    expect(env.badge.text).toBe('!');
    expect(env.badge.title).toBe(core.STRINGS.zh.badgeUnconfigured);
    for (const f of env.listeners.onAlarm ?? []) f({ name: 'cpmo-reading-keepalive' });
    expect(FakeWS.instances).toHaveLength(0);
  });

  it('连接：地址带编码后的令牌；连上发 hello（版本 / 帧版本 / UA）+ 20 s 心跳；角标 ON', () => {
    const env = makeBackgroundEnv({ token: 'a/b c' });
    expect(env.badge.text).toBe('OFF');
    expect(env.ws!.url).toBe(`ws://127.0.0.1:${READING_COMPANION_DEFAULT_PORT}/?token=a%2Fb%20c`);
    env.ws!.open();
    expect(env.ws!.sent[0]).toEqual({ type: 'hello', version: '0.2.0', protocol: 1, ua: 'test-ua' });
    expect(env.intervals).toContain(20000);
    expect(env.badge.text).toBe('ON');
  });

  it('断线退避：3 s 起翻倍；4001 / 4003 → 60 s；4002 → 15 s；连上重置', () => {
    const env = makeBackgroundEnv({ token: 't' });
    const lastWait = () => env.timers.filter((t) => !t.cleared).at(-1)!.ms;
    const reconnect = () => env.timers.filter((t) => !t.cleared).at(-1)!.fn();
    env.ws!.close(1006);
    expect(env.badge.text).toBe('OFF');
    expect(lastWait()).toBe(3000);
    reconnect();
    env.ws!.close(1006);
    expect(lastWait()).toBe(6000);
    reconnect();
    env.ws!.close(1006);
    expect(lastWait()).toBe(12000);
    reconnect();
    env.ws!.open();
    env.ws!.close(1006);
    expect(lastWait()).toBe(3000);
    reconnect();
    env.ws!.close(4001);
    expect(lastWait()).toBe(60000);
    reconnect();
    env.ws!.close(4003);
    expect(lastWait()).toBe(60000);
    reconnect();
    env.ws!.close(4002);
    expect(lastWait()).toBe(15000);
  });

  it('被 core 拒绝（4001）后，用户切标签也不抢着重连；普通断线则立即重连', () => {
    const env = makeBackgroundEnv({ token: 't' });
    env.ws!.close(4001);
    const n = FakeWS.instances.length;
    for (const f of env.listeners.onActivated ?? []) f({ tabId: 1 });
    expect(FakeWS.instances).toHaveLength(n);
  });

  it('tabs_list：≤30 个、标题 ≤80 码点、地址 ≤200', async () => {
    const tabs: Tab[] = Array.from({ length: 35 }, (_v, i) => ({ id: i + 1, url: `https://e.com/${'x'.repeat(300)}`, title: '😀'.repeat(100), active: i === 0, windowId: 1 }));
    const env = makeBackgroundEnv({ token: 't', tabs, activeTabId: 1 });
    env.ws!.open();
    const r = await env.cmd(1, 'tabs_list');
    expect(r.ok).toBe(true);
    expect(r.data).toHaveLength(30);
    expect(Array.from(r.data[0].title)).toHaveLength(80);
    expect(r.data[0].url.length).toBe(200);
    expect(r.data[0]).toMatchObject({ id: 1, active: true });
  });

  it('未知命令 / goto / tab_activate 的参数校验', async () => {
    const env = makeBackgroundEnv({ token: 't', tabs: [{ id: 3, url: 'https://a.com' }], activeTabId: 3 });
    env.ws!.open();
    expect(await env.cmd(1, 'self_destruct')).toEqual({ type: 'result', id: 1, ok: false, error: { code: 'unknown_action', message: 'action=self_destruct' } });
    expect((await env.cmd(2, 'goto', { url: 'javascript:alert(1)' })).error).toEqual({ code: 'bad_args', message: 'arg=url' });
    expect(await env.cmd(3, 'goto', { url: 'https://b.com', newTab: true })).toEqual({ type: 'result', id: 3, ok: true, data: { tabId: 99 } });
    expect((await env.cmd(4, 'goto', { url: 'https://c.com' })).data).toEqual({ tabId: 3 });
    expect(env.updated).toContainEqual({ id: 3, props: { url: 'https://c.com' } });
    expect((await env.cmd(5, 'tab_activate', { tabId: 'x' })).error.code).toBe('bad_args');
    expect((await env.cmd(6, 'tab_activate', { tabId: 404 })).error).toEqual({ code: 'bad_args', message: 'tabId=404' });
    expect((await env.cmd(7, 'tab_activate', { tabId: 3 })).data).toEqual({ ok: true, tabId: 3 });
  });

  it('内容命令：受限页 / 无活动标签 / 正常转发 / content 报错透传', async () => {
    const env = makeBackgroundEnv({
      token: 't',
      tabs: [{ id: 1, url: 'chrome://settings' }, { id: 2, url: 'https://ok.com' }],
      activeTabId: 1,
      content: (_tabId, payload) => (payload.action === 'highlight' ? { error: { code: 'block_not_found', message: 'block=3' } } : { title: 'T', echo: payload }),
    });
    env.ws!.open();
    expect((await env.cmd(1, 'page_read')).error).toEqual({ code: 'restricted_page', message: 'url=chrome://settings' });
    env.state.activeTabId = null;
    expect((await env.cmd(2, 'page_read')).error.code).toBe('no_active_tab');
    env.state.activeTabId = 2;
    expect(await env.cmd(3, 'page_read', { interactive: true })).toEqual({
      type: 'result',
      id: 3,
      ok: true,
      data: { title: 'T', echo: { action: 'page_read', args: { interactive: true } } },
    });
    expect(await env.cmd(4, 'highlight', { block: 3, note: 'x' })).toEqual({ type: 'result', id: 4, ok: false, error: { code: 'block_not_found', message: 'block=3' } });
  });

  it('content script 不在：注入 reading-core.js + content.js 与 content.css 后重试', async () => {
    const env = makeBackgroundEnv({ token: 't', tabs: [{ id: 2, url: 'https://ok.com' }], activeTabId: 2, content: () => ({ active: false }) });
    env.ws!.open();
    env.state.sendFails = 1;
    expect((await env.cmd(1, 'tour_state')).data).toEqual({ active: false });
    expect(env.injected).toEqual([{ js: ['reading-core.js', 'content.js'] }, { css: ['content.css'] }]);
  });

  it('事件：只转发 content script 的三种用户事件；页面跳转发 page_changed', async () => {
    const env = makeBackgroundEnv({ token: 't', tabs: [{ id: 5, url: 'https://ok.com' }], activeTabId: 5, content: () => ({ block: 3 }) });
    env.ws!.open();
    env.contentEvent({ type: 'event', name: 'tour_step', data: { index: 1, total: 3, block: 4, note: 'n' } });
    env.contentEvent({ type: 'event', name: 'page_changed', data: { url: 'x' } });
    env.contentEvent({ type: 'event', name: 'tour_end', data: {} }, { id: 'evil-ext', tab: { id: 5 } });
    env.contentEvent({ type: 'event', name: 'tour_end', data: {} }, { id: 'ext-id' });
    const events = () => env.ws!.sent.filter((f) => f.type === 'event');
    expect(events()).toEqual([{ type: 'event', name: 'tour_step', data: { index: 1, total: 3, block: 4, note: 'n' } }]);

    // 高亮后该标签页跳转 → page_changed（只发一次）
    await env.cmd(1, 'highlight', { block: 3, note: 'x' });
    expect(env.session.cpmoWatchTabId).toBe(5);
    for (const f of env.listeners.onUpdated ?? []) f(5, { status: 'loading' }, { id: 5, url: 'https://ok.com/next' });
    await settle();
    for (const f of env.listeners.onUpdated ?? []) f(5, { status: 'loading' }, { id: 5, url: 'https://ok.com/again' });
    await settle();
    expect(events().slice(1)).toEqual([{ type: 'event', name: 'page_changed', data: { url: 'https://ok.com/next' } }]);

    // 用户点「知道了」后不再盯这个标签页
    await env.cmd(2, 'highlight', { block: 3, note: 'x' });
    env.contentEvent({ type: 'event', name: 'highlight_ack', data: {} });
    await settle();
    for (const f of env.listeners.onUpdated ?? []) f(5, { status: 'loading' }, { id: 5, url: 'https://ok.com/3' });
    await settle();
    expect(events().map((e) => e.name)).toEqual(['tour_step', 'page_changed', 'highlight_ack']);
  });

  it('连接还没建好时的用户事件先排队，连上后跟在 hello 后补发', () => {
    const env = makeBackgroundEnv({ token: 't' });
    // 首个连接仍在 CONNECTING
    env.contentEvent({ type: 'event', name: 'tour_end', data: {} });
    env.ws!.open();
    expect(env.ws!.sent.map((f) => f.type)).toEqual(['hello', 'event']);
    expect(env.ws!.sent[1]).toEqual({ type: 'event', name: 'tour_end', data: {} });
  });
});
