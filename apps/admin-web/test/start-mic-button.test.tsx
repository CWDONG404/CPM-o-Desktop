/**
 * 开始按钮（components/start/StartMicButton.tsx，开始页用）：
 * - 标准档：原来的圆形麦克风——结构、类名、内联样式不变（外圈浅色读配色变量，缺省 = 原值 #FDF6F2）；
 * - 玻璃档：舞台 + 环外柔光 + 胶囊（声波 + 文字），文字走文案包（六语），不再靠 CSS content；可访问名始终是 startTalking；
 * - 连接中：按钮禁用，胶囊上的字换成 connecting。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { StartMicButton } from '../src/components/start/StartMicButton';
import { getMessages } from '../src/i18n/messages';
import { LOCALES } from '../src/i18n/locale';

const zh = getMessages('zh-CN').start.mic;
const render = (glass: boolean, starting = false, words = zh): string =>
  renderToStaticMarkup(<StartMicButton glass={glass} starting={starting} words={words} onStart={() => undefined} />);

describe('StartMicButton', () => {
  it('标准档：圆形麦克风原样（88px 圆、陶土外圈回退原值），没有胶囊结构', () => {
    const html = render(false);
    expect(html).toContain('class="cpm-mic-orb cpm-lg-hl"');
    expect(html).toContain(`aria-label="${zh.startTalking}"`);
    expect(html).toContain('width:88px;height:88px;border-radius:50%');
    expect(html).toContain('0 0 0 24px rgb(var(--cpm-pal-accent-pale-rgb, 253, 246, 242))');
    expect(html).toContain('anticon-audio');
    expect(html).not.toMatch(/cpm-mic-(stage|capsule|glow|label|wave)/);
  });

  it('玻璃档：舞台 + 柔光 + 胶囊（声波 + 文字），不写内联样式', () => {
    const html = render(true);
    expect(html).toMatch(/^<span class="cpm-mic-stage"><span class="cpm-mic-glow" aria-hidden="true"><\/span><button type="button" aria-label="开始说话" class="cpm-mic-capsule cpm-lg-hl">/);
    expect(html).toContain('<span class="cpm-mic-wave" aria-hidden="true"></span><span class="cpm-mic-label">开始说话</span>');
    expect(html).not.toContain('style=');
    expect(html).not.toContain('cpm-mic-orb');
  });

  it('连接中：禁用，胶囊上换成「正在连接…」，可访问名不变', () => {
    const html = render(true, true);
    expect(html).toContain('disabled=""');
    expect(html).toContain(`<span class="cpm-mic-label">${zh.connecting}</span>`);
    expect(html).toContain(`aria-label="${zh.startTalking}"`);
    expect(render(false, true)).toContain('disabled=""');
  });

  it.each(LOCALES)('%s：胶囊文字取自文案包', (locale) => {
    const words = getMessages(locale).start.mic;
    expect(words.startTalking.trim()).not.toBe('');
    expect(words.connecting.trim()).not.toBe('');
    const html = render(true, false, words);
    expect(html).toContain(`<span class="cpm-mic-label">${words.startTalking}</span>`);
    expect(render(true, true, words)).toContain(`<span class="cpm-mic-label">${words.connecting}</span>`);
  });
});
