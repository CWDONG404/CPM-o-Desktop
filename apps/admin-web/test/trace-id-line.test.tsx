/**
 * 标题下方的 Trace ID（TraceIdLine）：有 32 位 id 才出完整小字，点字复制的是全文；空字符串与缺省都不出。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TraceIdLine } from '../src/components/TraceIdLine';

const TRACE = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

describe('标题下方 Trace ID', () => {
  it('写出完整 id，按钮的无障碍名就是这段字', () => {
    const html = renderToStaticMarkup(<TraceIdLine traceId={TRACE} />);
    expect(html).toContain('cpm-trace-id-line');
    expect(html).toContain(`>${TRACE}<`);
    expect(html).toContain(`aria-label="${TRACE}"`);
    expect(html).not.toContain('…');
  });

  it('没有 id 时不出', () => {
    expect(renderToStaticMarkup(<TraceIdLine traceId={undefined} />)).toBe('');
    expect(renderToStaticMarkup(<TraceIdLine traceId="" />)).toBe('');
  });
});
