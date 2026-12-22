/**
 * 记忆页（pages/MemoryPage + MemoryForegroundCard + memoryParts + utils/memoryDisplay）：
 * - 压缩失败码 → 一句人话（超时 / 鉴权 / 404 / 限流 / 5xx / 其它 HTTP / 格式不符 / 截断 / 兜底）；
 * - 长期记忆注入 token 预算读配置 memory.l1TokenBudget（不再写死 400），只算会注入的条目；配置读不到时只报已用量并如实说明；
 * - 长期记忆卡：类别 / 标题 + 摘要 / 状态，不注入的条目（已完成待办、被取代）标「不注入」；
 * - 顺序：「它记得什么」（长期记忆 / L2）在前，前台会话记忆的压缩状态在后；
 * - 压缩失败行：人话 + 失败次数（等待重试时注明自动重试）+「检查任务模型配置」入口，原始错误码默认收起。
 * 本仓前端测试没有 DOM：renderToStaticMarkup + MemoryRouter + QueryClientProvider（数据预先 setQueryData 进缓存）。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import type { ForegroundMemoryView } from '@cpmo/protocol';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    location: { protocol: 'http:', host: 'test.local', search: '' },
  };
});

import MemoryPage from '../src/pages/MemoryPage';
import { CompressionErrorLine } from '../src/pages/MemoryForegroundCard';
import { TokenBudgetBar } from '../src/pages/memoryParts';
import { compressionErrorText, l1TokenBudgetOf } from '../src/utils/memoryDisplay';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import type { ConfigFieldDescriptor, ConfigNamespaceDescriptor } from '../src/types/api';
import { seedStore } from './helpers/ssrStore';

function budgetField(value: unknown): ConfigFieldDescriptor {
  return { key: 'l1TokenBudget', kind: 'number', defaultValue: 400, value, uiHint: { label: 'L1 token 预算', tier: 'common' } } as ConfigFieldDescriptor;
}

function memoryConfig(budget: unknown): ConfigNamespaceDescriptor {
  return { namespace: 'memory', label: '记忆中心', version: 1, fields: [budgetField(budget)] };
}

function foreground(overrides: Partial<ForegroundMemoryView> = {}): ForegroundMemoryView {
  return {
    sessionId: 'sess_1',
    namespace: 'default',
    version: 3,
    text: '',
    schemaVersion: 1,
    events: [],
    summaries: [],
    cursor: { id: 0, offset: 0 },
    closed: false,
    updatedAt: 1_000,
    retryAt: 0,
    failures: 2,
    status: 'retrying',
    lastError: 'compression_http_401',
    ...overrides,
  };
}

function render(node: React.ReactElement, seed: (client: QueryClient) => void = () => undefined): string {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  seed(client);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

/** 文案表已迁到 i18n：断言用 zh-CN 包（原文语言）。 */
const zhMemory = getMessages('zh-CN').memory;
const errorText = (code: string): string => compressionErrorText(zhMemory.compressionErrors, code);

describe('compressionErrorText', () => {
  it('已知错误码各给一句人话', () => {
    expect(errorText('compression_timeout')).toContain('超时');
    expect(errorText('compression_http_401')).toContain('API Key');
    expect(errorText('compression_http_403')).toContain('鉴权');
    expect(errorText('compression_http_404')).toContain('端点地址或模型名');
    expect(errorText('compression_http_429')).toContain('限流');
    expect(errorText('compression_http_502')).toBe('任务模型服务出错了（HTTP 502）');
    expect(errorText('compression_http_400')).toBe('任务模型返回了错误（HTTP 400）');
    for (const code of ['compression_invalid_summary', 'compression_invalid_events', 'compression_invalid_sources', 'compression_invalid_response']) {
      expect(errorText(code)).toBe('任务模型的输出不符合压缩格式');
    }
    expect(errorText('compression_incomplete_response')).toContain('不完整');
  });

  it('兜底码与不认识的码统称「压缩失败」', () => {
    expect(errorText('compression_failed')).toBe('压缩失败');
    expect(errorText('something_else')).toBe('压缩失败');
  });
});

describe('l1TokenBudgetOf', () => {
  it('读 memory.l1TokenBudget 的当前值', () => {
    expect(l1TokenBudgetOf(memoryConfig(120))).toBe(120);
  });

  it('没取到 / 不是正整数 → undefined（不拿默认值冒充）', () => {
    expect(l1TokenBudgetOf(undefined)).toBeUndefined();
    expect(l1TokenBudgetOf({ fields: [] })).toBeUndefined();
    expect(l1TokenBudgetOf(memoryConfig('400'))).toBeUndefined();
    expect(l1TokenBudgetOf(memoryConfig(0))).toBeUndefined();
    expect(l1TokenBudgetOf(memoryConfig(1.5))).toBeUndefined();
  });

  it('四个术语都有释义', () => {
    for (const key of ['l1', 'l2', 'fts', 'vector'] as const) expect(zhMemory.terms[key].length).toBeGreaterThan(10);
  });
});

describe('TokenBudgetBar', () => {
  it('有预算：已用 / 预算 + 超预算标注', () => {
    const html = render(<TokenBudgetBar used={150} budget={120} budgetError={false} />);
    expect(html).toContain('~150 / 120 tokens · 超预算');
    expect(html).toContain('role="meter"');
    expect(html).toContain('aria-valuemax="120"');
  });

  it('预算读不到 / 读取中：只报已用量，不画预算条', () => {
    expect(render(<TokenBudgetBar used={50} budget={undefined} budgetError />)).toContain('~50 tokens · 预算读不到');
    const loading = render(<TokenBudgetBar used={50} budget={undefined} budgetError={false} />);
    expect(loading).toContain('预算读取中');
    expect(loading).not.toContain('role="meter"');
  });
});

describe('CompressionErrorLine', () => {
  it('人话 + 次数 + 去检查任务模型配置；原始错误码默认收起', () => {
    const html = render(<CompressionErrorLine code="compression_http_401" failures={2} retrying />);
    expect(html).toContain('鉴权没通过');
    expect(html).toContain('已失败 2 次，稍后自动重试');
    expect(html).toContain('href="/settings?ns=brain"');
    expect(html).toContain('检查任务模型配置');
    expect(html).toContain('详情');
    expect(html).not.toContain('compression_http_401');
  });

  it('不在等待重试时不说「自动重试」', () => {
    expect(render(<CompressionErrorLine code="compression_timeout" failures={1} retrying={false} />)).toContain('已失败 1 次）');
  });
});

describe('MemoryPage', () => {
  const seed = (budget: unknown) => (client: QueryClient) => {
    client.setQueryData(['memory'], {
      l1: [],
      events: [
        { id: 'mev_1', kind: 'preference', title: '称呼', summary: '用户希望被叫张三', status: 'unknown', time: null, sources: [{ type: 'tool' }], createdAt: 1, updatedAt: 3 },
        { id: 'mev_2', kind: 'task', title: '提交周报', summary: '周报已经发给主管', status: 'completed', time: '周五', sources: [{ type: 'task', taskId: 't1' }], createdAt: 1, updatedAt: 2 },
      ],
      l2: [],
      indexHealth: { namespace: 'default', l2Total: 3, ftsRows: 3, vecRows: 2, vectorEnabled: true, segmenterEnabled: true },
      foreground: [foreground()],
    });
    client.setQueryData(['config', 'memory'], memoryConfig(budget));
  };

  it('预算按配置显示（不是写死的 400）', () => {
    const html = render(<MemoryPage />, seed(120));
    expect(html).toContain('/ 120 tokens');
    expect(html).not.toContain('/ 400 tokens');
  });

  it('长期记忆卡：类别 / 内容 / 状态；只有会注入的条目计入预算，其余标「不注入」', () => {
    const html = render(<MemoryPage />, seed(400));
    expect(html).toContain('偏好');
    expect(html).toContain('用户希望被叫张三');
    expect(html).toContain('已完成');
    expect(html).toContain('不注入');
    expect(html.indexOf('称呼')).toBeLessThan(html.indexOf('提交周报')); // 会注入的排前
  });

  it('先长期记忆 / L2，后前台会话记忆；压缩失败走人话', () => {
    const html = render(<MemoryPage />, seed(400));
    const l1 = html.indexOf('长期记忆');
    const l2 = html.indexOf('L2 汇总提炼层');
    const fg = html.indexOf('前台会话记忆（压缩状态）');
    expect(l1).toBeGreaterThan(-1);
    expect(l2).toBeGreaterThan(l1);
    expect(fg).toBeGreaterThan(l2);
    expect(html).toContain('鉴权没通过');
    expect(html).not.toContain('compression_http_401');
  });
});
