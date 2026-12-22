/**
 * 会话舱常驻动画（components/session/SessionDock.tsx 的 DOCK_MOTION_CSS + theme/glass.css 第 8 节）：
 * - 标准档：关键帧只动 transform / opacity（交给合成器，主线程不逐帧重算样式、不逐帧重绘）。录音脉冲 = 红点 ::after 扩散环：
 *   按最大尺寸画（8px 红点两侧各外扩 5px），从红点大小（8/18）放开并淡出（0.45 → 0，70% 起不可见）——与原先 box-shadow 0 → 5px
 *   的扩散同形；环色继承红点底色，样式里不写色值；
 * - 类名钩子：录音中 = cpm-dock-rec-dot is-pulsing；静音 = cpm-dock-rec-dot is-muted；减少动态效果 = 只有 cpm-dock-rec-dot；
 *   心跳灯有拍 = is-beating。红点内联 background = STATUS_CRITICAL_FILL（暗色方案本身亮一档），组件上不写内联 animation；
 * - 减少动态效果：媒体查询里心跳灯、会话舱里的处理中图标 animation: none，扩散环不生成；
 * - 玻璃档：红点定格为静态光圈（box-shadow 外扩 3px，色 = 红点底色的 16%：读红点内联的 --cpm-rec-dot，不写色值），静音不出光圈；
 *   扩散环不生成、心跳灯与处理中图标不动——按类名钩子认，不再按 role / aria-hidden 结构认。
 */
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// 本仓前端测试没有 DOM 环境：SessionDock 的依赖（store 的 dev 调试口等）在载入时就碰 window，
// prefersReducedMotion() 读 window.matchMedia——载入前摆一个最小的 window（vi.hoisted 先于 import 执行）。
const motion = vi.hoisted(() => {
  const state = { reduced: false };
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: (query: string) => ({ matches: state.reduced && query.includes('prefers-reduced-motion'), addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
  };
  return state;
});

import { DOCK_MOTION_CSS, HeartbeatDot, RecordingBadge } from '../src/components/session/SessionDock';
import { STATUS_CRITICAL_FILL } from '../src/theme/tokens';

/** 顶层逐条取块（@media 整块算一条，里面的规则另取）。 */
function blocks(css: string): Array<{ prelude: string; body: string }> {
  const out: Array<{ prelude: string; body: string }> = [];
  let i = 0;
  while (i < css.length) {
    const open = css.indexOf('{', i);
    if (open < 0) break;
    let depth = 0;
    let j = open;
    for (; j < css.length; j += 1) {
      if (css[j] === '{') depth += 1;
      else if (css[j] === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    out.push({ prelude: css.slice(i, open).trim(), body: css.slice(open + 1, j) });
    i = j + 1;
  }
  return out;
}
const declared = (body: string): string[] => [...body.matchAll(/([a-z-]+)\s*:/g)].map((match) => match[1]!);
const keyframes = blocks(DOCK_MOTION_CSS).filter((block) => block.prelude.startsWith('@keyframes'));
const ruleBody = (selector: string, css = DOCK_MOTION_CSS): string | undefined => blocks(css).find((block) => block.prelude === selector)?.body;

beforeEach(() => {
  motion.reduced = false;
});

describe('DOCK_MOTION_CSS：只走合成器', () => {
  it('两组关键帧（心跳 / 录音脉冲）只动 transform 与 opacity，不再动 box-shadow', () => {
    expect(keyframes.map((block) => block.prelude)).toEqual(['@keyframes cpm-dock-beat', '@keyframes cpm-dock-pulse']);
    for (const block of keyframes) {
      for (const frame of blocks(block.body)) expect(declared(frame.body).every((prop) => prop === 'transform' || prop === 'opacity'), `${block.prelude} ${frame.prelude}`).toBe(true);
    }
    expect(DOCK_MOTION_CSS).not.toContain('box-shadow');
  });

  it('扩散环：按最大尺寸画在红点四周，从红点大小放开并淡出（与原 box-shadow 0 → 5px、0.45 → 0 同形，70% 起不可见）', () => {
    const ring = ruleBody('.cpm-dock-rec-dot.is-pulsing::after');
    expect(ring).toBeDefined();
    expect(ring).toContain("content: ''");
    expect(ring).toContain('position: absolute');
    expect(ring).toContain('inset: -5px');
    expect(ring).toContain('border-radius: 50%');
    expect(ring).toContain('opacity: 0');
    expect(ring).toContain('pointer-events: none');
    expect(ring).toContain('animation: cpm-dock-pulse 1.6s ease-out infinite');
    expect(ruleBody('.cpm-dock-rec-dot')).toContain('position: relative');
    const frames = blocks(keyframes[1]!.body);
    expect(frames.map((frame) => frame.prelude)).toEqual(['0%', '70%, 100%']);
    const startScale = Number(/scale\(([\d.]+)\)/.exec(frames[0]!.body)?.[1]);
    expect(startScale).toBeCloseTo(8 / 18, 5);
    expect(frames[0]!.body).toContain('opacity: 0.45');
    expect(frames[1]!.body).toContain('transform: scale(1)');
    expect(frames[1]!.body).toContain('opacity: 0');
  });

  it('心跳灯：有拍时类名挂动画（0.5s 一拍，scale 1.6 → 1）', () => {
    expect(ruleBody('.cpm-dock-heartbeat.is-beating')).toContain('animation: cpm-dock-beat 0.5s ease-out');
    expect(blocks(keyframes[0]!.body).map((frame) => frame.body.trim())).toEqual(['transform: scale(1.6);', 'transform: scale(1);']);
  });

  it('不写死色值：环色继承红点底色（STATUS_CRITICAL_FILL，暗色方案亮一档时环跟着亮）', () => {
    expect(ruleBody('.cpm-dock-rec-dot.is-pulsing::after')).toContain('background-color: inherit');
    expect(DOCK_MOTION_CSS).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
  });

  it('减少动态效果：心跳灯、会话舱里的处理中图标停住，扩散环不生成（设置中途切换也立即生效）', () => {
    const media = blocks(DOCK_MOTION_CSS).find((block) => block.prelude === '@media (prefers-reduced-motion: reduce)');
    expect(media).toBeDefined();
    const inner = blocks(media!.body);
    const stop = inner.find((rule) => rule.body.includes('animation: none !important'));
    expect(stop?.prelude.split(',').map((part) => part.trim())).toEqual(expect.arrayContaining(['.cpm-dock-heartbeat', '.cpm-dock-bar .anticon-spin', '.cpm-dock-panel .anticon-spin']));
    // 与环的出场规则同一选择器（同优先级、排在后面才压得住 content: ''）
    expect(inner.find((rule) => rule.prelude === '.cpm-dock-rec-dot.is-pulsing::after')?.body).toContain('content: none');
  });
});

describe('组件：类名钩子与内联样式', () => {
  it('录音中：红点挂 is-pulsing，内联只剩尺寸 / 圆角 / background（原写法）/ display，没有内联 animation', () => {
    const html = renderToStaticMarkup(<RecordingBadge muted={false} />);
    expect(html).toContain('class="cpm-dock-rec-dot is-pulsing"');
    // --cpm-rec-dot = 红点底色（玻璃档静态光圈读它）；标准档没有规则读它，渲染不变
    expect(html).toContain(`style="width:8px;height:8px;border-radius:50%;background:${STATUS_CRITICAL_FILL};display:inline-block;--cpm-rec-dot:${STATUS_CRITICAL_FILL}"`);
    expect(html).not.toContain('animation');
    expect(html).toContain('role="status"');
  });

  it('静音：灰点、不脉冲，挂 is-muted（玻璃档据此不出光圈）', () => {
    const html = renderToStaticMarkup(<RecordingBadge muted />);
    expect(html).toContain('class="cpm-dock-rec-dot is-muted"');
    expect(html).not.toContain('is-pulsing');
    expect(html).not.toContain(STATUS_CRITICAL_FILL);
  });

  it('减少动态效果：红点静止、心跳灯不跳（录音中仍不挂 is-muted：玻璃档照样有静态光圈）', () => {
    motion.reduced = true;
    const recording = renderToStaticMarkup(<RecordingBadge muted={false} />);
    expect(recording).toContain('class="cpm-dock-rec-dot"');
    expect(recording).not.toContain('is-pulsing');
    expect(renderToStaticMarkup(<HeartbeatDot lane="listen" beatKey={1} />)).not.toContain('is-beating');
  });

  it('心跳灯：有拍挂 is-beating、等首拍时不挂；都不写内联 animation', () => {
    const beating = renderToStaticMarkup(<HeartbeatDot lane="speak" beatKey={1_700_000_000_000} />);
    expect(beating).toContain('class="cpm-dock-heartbeat is-beating"');
    expect(beating).not.toContain('animation');
    const waiting = renderToStaticMarkup(<HeartbeatDot lane={undefined} beatKey={undefined} />);
    expect(waiting).toContain('class="cpm-dock-heartbeat"');
    expect(waiting).not.toContain('is-beating');
  });
});

describe('玻璃档（glass.css 第 8 节）：三个动画定格，红点改静态光圈', () => {
  const css = fs.readFileSync(path.join(__dirname, '../src/theme/glass.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = (selector: string): string | undefined =>
    blocks(css).find((block) => block.prelude.split(',').map((part) => part.trim()).includes(selector))?.body;

  it('红点：不动画、静态光圈（色 = 红点底色的 16%，读 --cpm-rec-dot，不写色值）；扩散环 ::after 不生成', () => {
    const dot = rule("[data-cpm-theme='glass'] .cpm-dock-bar .cpm-dock-rec-dot");
    expect(dot).toContain('animation: none !important');
    expect(dot).toContain('box-shadow: 0 0 0 3px color-mix(in srgb, var(--cpm-rec-dot, transparent) 16%, transparent)');
    const ring = rule("[data-cpm-theme='glass'] .cpm-dock-bar .cpm-dock-rec-dot::after");
    expect(ring).toContain('content: none');
    expect(ring).toContain('animation: none !important');
    // 会话舱这几条都不写色值（以前写死 rgba(185, 28, 28, 0.16)：暗色方案调亮了红点、光圈还是暗红；静音灰点也带一圈红）
    for (const selector of ["[data-cpm-theme='glass'] .cpm-dock-bar .cpm-dock-rec-dot", "[data-cpm-theme='glass'] .cpm-dock-bar .cpm-dock-rec-dot.is-muted", "[data-cpm-theme='glass'] .cpm-dock-bar .cpm-dock-rec-dot::after"]) {
      expect(rule(selector), selector).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
    }
  });

  it('静音（is-muted 灰点）不出光圈', () => {
    expect(rule("[data-cpm-theme='glass'] .cpm-dock-bar .cpm-dock-rec-dot.is-muted")).toContain('box-shadow: none');
  });

  it('心跳灯与处理中图标不动', () => {
    expect(rule("[data-cpm-theme='glass'] .cpm-dock-bar .cpm-dock-heartbeat")).toContain('animation: none !important');
    for (const scope of ['.cpm-dock-bar', '.cpm-dock-panel', '.cpm-prompt-card']) expect(rule(`[data-cpm-theme='glass'] ${scope} .anticon-spin`)).toContain('animation: none !important');
  });

  it('按类名钩子认红点，不再按 role / aria-hidden 结构认（改组件结构不会让定格悄悄失效）', () => {
    expect(css).not.toMatch(/\[role='status'\]\s*>\s*span\[aria-hidden\]/);
  });
});
