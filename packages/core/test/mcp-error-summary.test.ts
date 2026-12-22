/**
 * MCP 连接失败原因摘要：能力页卡头只放一行——HTTP 端点回错误页时 SDK 报错夹整段 HTML，要剥掉。
 */
import { describe, expect, it } from 'vitest';
import { summarizeConnectError } from '../src/plugins/mcp';

describe('summarizeConnectError', () => {
  it('普通报错原样保留', () => {
    expect(summarizeConnectError(new Error('fetch failed'))).toBe('fetch failed');
    expect(summarizeConnectError('工具发现超时（15000ms）')).toBe('工具发现超时（15000ms）');
  });

  it('夹 HTML 错误页：丢正文、保留前缀并补上 <title>', () => {
    const html =
      '<!doctype html><html><head><title>Example Domain</title><style>body{color:red}</style></head>' +
      '<body><div><h1>Example Domain</h1><p>This domain is for use in documentation examples.</p></div></body></html>';
    const summary = summarizeConnectError(new Error(`Streamable HTTP error: Error POSTing to endpoint: ${html}`));
    expect(summary).toBe('Streamable HTTP error: Error POSTing to endpoint: Example Domain');
    expect(summary).not.toMatch(/[<>]/);
  });

  it('没有 <title> 的 HTML 也不会把标签带出来', () => {
    const summary = summarizeConnectError(new Error('Error POSTing to endpoint (HTTP 502): <html><body><h1>502 Bad Gateway</h1></body></html>'));
    expect(summary).toBe('Error POSTing to endpoint (HTTP 502):');
  });

  it('超长截断到 200 字以内并带省略号', () => {
    const summary = summarizeConnectError(new Error('x'.repeat(500)));
    expect(summary.length).toBe(200);
    expect(summary.endsWith('…')).toBe(true);
  });

  it('空白折叠成单行', () => {
    expect(summarizeConnectError(new Error('spawn npx\n   ENOENT\t(no such file)'))).toBe('spawn npx ENOENT (no such file)');
  });
});
