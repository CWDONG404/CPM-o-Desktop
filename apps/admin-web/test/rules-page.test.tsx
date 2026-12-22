/**
 * 自动化页（pages/RulesPage + RuleTable + RulePerception + RuleHitLog）静态渲染：
 * - 标题「自动化」，三个页签 规则 / 唤醒与人脸 / 命中记录；界面不出内部代号 G1 / G2 / G3；
 * - 规则表：任务模型提议且未启用的置顶；没绑定定时任务的定时规则（只记了 cron 表达式的旧规则、任务模型自拟的 {cron}）
 *   规则闸不会触发，旁边标「不会触发 · 请重新选择定时任务」，选了定时任务的不提示；
 * - 缺模型（源码运行）：一句人话 + 下载命令可复制（node scripts/download-models.mjs 保留）；桌面版的各状态见 perception-status-card.test.tsx；
 * - 命中记录：metrics 事件 → 行、按规则计数。
 * 本仓前端测试没有 DOM：renderToStaticMarkup + MemoryRouter + QueryClientProvider（数据预先 setQueryData 进缓存）。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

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

import RulesPage from '../src/pages/RulesPage';
import { RuleTable, isPendingReview, sortRules } from '../src/pages/RuleTable';
import { DOWNLOAD_MODELS_COMMAND, EngineStatusLine } from '../src/pages/RulePerception';
import { hitCountsByRule, toRuleHitRow } from '../src/pages/RuleHitLog';
import type { MetricEvent, Rule } from '../src/types/api';
import { getMessages } from '../src/i18n/messages';

const ZH = getMessages('zh-CN');
const ENGINE_TEXT = { text: ZH.automation.perception, where: ZH.pageSettings.where.perception };

function rule(partial: Partial<Rule> & Pick<Rule, 'id' | 'trigger' | 'action'>): Rule {
  return { source: 'user', priority: 3, cooldown_ms: 60_000, enabled: true, ...partial };
}

const LEGACY_SCHEDULE = rule({ id: 'rule_legacy', trigger: { kind: 'schedule', params: { expr: '0 8 * * *' } }, action: { kind: 'speak', payload: { text: '早' } } });
const PICKED_SCHEDULE = rule({ id: 'rule_picked', trigger: { kind: 'schedule', params: { jobId: 'job7' } }, action: { kind: 'speak', payload: { text: '七点' } } });
const MODEL_SCHEDULE = rule({ id: 'rule_model', source: 'brain', enabled: false, trigger: { kind: 'schedule', params: { cron: '0 9 * * 1' } }, action: { kind: 'speak', payload: { text: '周一' } } });
const PENDING = rule({ id: 'rule_pending', source: 'brain', enabled: false, priority: 5, trigger: { kind: 'keyword', params: { keyword: '小助手' } }, action: { kind: 'speak', payload: { text: '在' } } });

function render(node: React.ReactElement, seed: (client: QueryClient) => void = () => undefined): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  seed(client);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('RulesPage', () => {
  it('标题「自动化」+ 三个页签，不出 G1 / G2 / G3', () => {
    const html = render(<RulesPage />, (client) => {
      client.setQueryData(['rules'], [PICKED_SCHEDULE]);
      client.setQueryData(['rule-hits'], []);
    });
    expect(html).toContain('自动化');
    for (const label of ['规则', '唤醒与人脸', '命中记录']) expect(html).toContain(`>${label}<`);
    expect(html).not.toMatch(/G[123]/);
    expect(html).toContain('新建规则');
  });
});

describe('RuleTable', () => {
  it('待审核置顶，其余按优先级', () => {
    const sorted = sortRules([PICKED_SCHEDULE, LEGACY_SCHEDULE, PENDING]);
    expect(sorted[0]?.id).toBe('rule_pending');
    expect(isPendingReview(PENDING)).toBe(true);
    expect(isPendingReview(PICKED_SCHEDULE)).toBe(false);
  });

  it('没绑定定时任务的定时规则：标「不会触发 · 请重新选择定时任务」，读屏全文说清现在不会触发；选过定时任务的不提示', () => {
    const legacyHtml = render(<RuleTable rules={[LEGACY_SCHEDULE]} hitCounts={new Map()} onEdit={() => undefined} />);
    expect(legacyHtml).toContain('不会触发 · 请重新选择定时任务');
    expect(legacyHtml).toContain('cpm-rule-legacy-schedule');
    expect(legacyHtml).toContain('aria-label="这条规则没有绑定定时任务，现在不会触发，请重新选择。它只记了 cron 表达式「0 8 * * *」（旧版表单写的），规则闸只认定时任务。点这里选一个定时任务。"');
    const modelHtml = render(<RuleTable rules={[MODEL_SCHEDULE]} hitCounts={new Map()} onEdit={() => undefined} />);
    expect(modelHtml).toContain('不会触发 · 请重新选择定时任务');
    expect(modelHtml).toContain('它的触发参数里没有定时任务（jobId），规则闸不认。');
    const pickedHtml = render(<RuleTable rules={[PICKED_SCHEDULE]} hitCounts={new Map([['rule_picked', 2]])} onEdit={() => undefined} />);
    expect(pickedHtml).not.toContain('请重新选择定时任务');
    expect(pickedHtml).toContain('>2<');
  });
});

describe('EngineStatusLine', () => {
  it('源码运行缺模型：人话 + 可复制的开发者下载命令', () => {
    const html = render(<EngineStatusLine {...ENGINE_TEXT} engine="face" status={{ enabled: true, modelsPresent: false, missingModels: ['face/det_500m.onnx'], running: false }} />);
    expect(DOWNLOAD_MODELS_COMMAND).toBe('node scripts/download-models.mjs');
    expect(html).toContain('缺少模型文件（face/det_500m.onnx）');
    expect(html).toContain('重启服务后生效');
    expect(html).toContain(DOWNLOAD_MODELS_COMMAND);
    expect(html).toContain('ant-typography-copy');
    expect(html).toContain('已降级');
  });

  it('模型齐全：「已就绪」，不出下载指引', () => {
    const html = render(<EngineStatusLine {...ENGINE_TEXT} engine="kws" status={{ enabled: true, modelsPresent: true, missingModels: [], running: true }} />);
    expect(html).toContain('已就绪');
    expect(html).not.toContain('运行中');
    expect(html).not.toContain(DOWNLOAD_MODELS_COMMAND);
  });
});

describe('命中记录', () => {
  it('metrics 事件 → 行；按规则计数', () => {
    const events = [
      { id: 1, kind: 'reflex_action_ms', ts: 10, refId: 'rule_a', value: 12, payload: { action: 'speak', status: 'ok', matched: '小助手' } },
      { id: 2, kind: 'reflex_action_ms', ts: 20, refId: 'rule_a', value: 30, payload: { action: 'tool', status: 'timeout' } },
      { id: 3, kind: 'reflex_action_ms', ts: 30, refId: 'rule_b', payload: {} },
    ] as unknown as MetricEvent[];
    const rows = events.map(toRuleHitRow);
    expect(rows[0]).toEqual({ key: '1', ruleId: 'rule_a', hitAt: 10, matched: '小助手', action: 'speak', status: 'ok', durationMs: 12 });
    expect(rows[2]).toMatchObject({ matched: '—', action: '—', status: 'ok', durationMs: 0 });
    expect(hitCountsByRule(rows)).toEqual(new Map([['rule_a', 2], ['rule_b', 1]]));
  });
});
