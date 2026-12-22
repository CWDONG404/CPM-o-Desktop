/**
 * 画布全屏铺满（fill）：全屏时内容区跟着撑满，不再停在普通弹窗的高度——
 * - 自定义画布沙盒：iframe 不再带固定像素高度（默认 320 / 模板 CANVAS.height），改成 flex 铺满父容器；
 * - 图表：外层按 flex 铺满（画幅高度随容器量出来）；
 * - 不带 fill 时与原来逐字一致（普通弹窗 / 对话流内联不受影响）。
 * - 模板 js 等首批数据到了再执行（顶层直接读 CANVAS.data 不再读到 null 抛错），用户代码里的 </script> 不会提前结束脚本。
 * 弹窗本身（同组的收藏 / 全屏 / 关闭、全屏时让出桌面壳标题栏区）由预览实测，antd Modal 走 portal 不进 SSR。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CanvasSandbox } from '../src/components/canvas/CanvasSandbox';
import { ChartCanvas } from '../src/components/canvas/presets/ChartCanvas';

const code = { html: '<div id="app">二元一次方程组</div>', height: 520 };

describe('CanvasSandbox fill', () => {
  it('不带 fill：iframe 用模板声明的固定高度', () => {
    const html = renderToStaticMarkup(<CanvasSandbox code={code} data={{}} dataVersion={1} />);
    expect(html).toMatch(/<iframe[^>]*style="[^"]*height:520px/);
    expect(html).not.toContain('flex:1 1 0');
  });

  it('fill：iframe 与外层都按 flex 铺满，不再带固定像素高度', () => {
    const html = renderToStaticMarkup(<CanvasSandbox code={code} data={{}} dataVersion={1} fill />);
    const iframe = /<iframe[^>]*style="([^"]*)"/.exec(html)?.[1] ?? '';
    expect(iframe).toContain('flex:1 1 0');
    expect(iframe).not.toMatch(/(^|;)height:\d+px/);
    expect(html).toMatch(/^<div style="[^"]*flex:1 1 0[^"]*display:flex;flex-direction:column/);
  });
});

describe('ChartCanvas fill', () => {
  const data = { categories: ['一', '二'], series: [{ name: 'x', values: [1, 2] }] };

  it('不带 fill：外层不参与 flex', () => {
    const html = renderToStaticMarkup(<ChartCanvas chartType="bar" data={data} expanded />);
    expect(html).not.toContain('flex:1 1 0');
  });

  it('fill：外层按 flex 铺满（画幅高度随容器量出来）', () => {
    const html = renderToStaticMarkup(<ChartCanvas chartType="bar" data={data} expanded fill />);
    expect(html).toContain('flex:1 1 0');
    expect(html).toContain('min-height:0');
  });
});

/** 从 SSR 输出里取出 iframe 的 srcdoc（反转义 HTML 实体）。 */
function srcDocOf(html: string): string {
  const raw = /srcDoc="([^"]*)"/i.exec(html)?.[1] ?? '';
  return raw.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#x27;/g, "'").replace(/&amp;/g, '&');
}

describe('CanvasSandbox 模板 js 延后到首批数据', () => {
  const js = 'var D = CANVAS.data; document.getElementById("app").textContent = D.methods[0].eqs[0]; if (1 < 2) { var s = "</script>"; }';

  it('body 里不再直接内联模板 js；首个 data 消息后才执行', () => {
    const doc = srcDocOf(renderToStaticMarkup(<CanvasSandbox code={{ html: '<div id="app"></div>', js }} data={{}} dataVersion={1} />));
    const body = doc.slice(doc.indexOf('<body>'));
    expect(body).not.toContain('<script>');
    expect(body).not.toContain('CANVAS.data');
    expect(doc).toContain('var USER_JS = ');
    // data 分支先通知已注册的监听，再执行模板 js
    expect(doc).toMatch(/listeners\[i\]\(d\.data\)[\s\S]*startUserCode\(\);/);
  });

  it('模板 js 里的 </script> 被转义，不会提前结束 head 脚本；内容可原样还原', () => {
    const doc = srcDocOf(renderToStaticMarkup(<CanvasSandbox code={{ html: '<div id="app"></div>', js }} data={{}} dataVersion={1} />));
    const literal = /var USER_JS = ("(?:[^"\\]|\\.)*");/.exec(doc)?.[1] ?? '';
    expect(literal).not.toContain('</script>');
    expect(JSON.parse(literal)).toBe(js);
  });

  it('没有 js 的模板：USER_JS 为空串', () => {
    const doc = srcDocOf(renderToStaticMarkup(<CanvasSandbox code={{ html: '<b>hi</b>' }} data={{}} dataVersion={1} />));
    expect(doc).toContain('var USER_JS = "";');
  });
});

