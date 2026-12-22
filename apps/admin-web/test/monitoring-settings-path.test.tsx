/**
 * 监控页里指向设置的路径（metrics / otel 两个配置面归「开发者」组（key diagnostics，10-16 前叫「诊断」）的「开发者选项」块，旧文案「设置 › 高级 › …」「设置 › 诊断 › …」失效）：
 * - 阈值告警：「设置 › 开发者 › 开发者选项 › 监控」+ 深链 /settings?ns=metrics（开设置弹窗定位到该面）；
 * - 端到端回合区块 OTel 未开：「设置 › 开发者 › 开发者选项 › 链路追踪导出（OTel）」+ 深链 /settings?ns=otel&field=enabled；
 * - 路径与分组模型一致：两个面都归诊断组，文案包里组名 / 块名就是路径中间两段，深链解析落诊断组的对应面。
 * 本仓库前端测试不带 DOM 环境：静态渲染 + QueryClientProvider（数据预先 setQueryData）。
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { TurnTracesPanel } from '../src/components/metrics/TurnTracesPanel';
import { SETTINGS_SECTIONS, buildSettingsSections, parseSettingsQuery, resolveSettingsTarget } from '../src/components/settings/settingsSections';
import { zhCN } from '../src/i18n/messages/zh-CN';
import { MetricThresholdAlert } from '../src/pages/dev/MonitoringPage';
import type { MetricAlert, TurnTraceListPayload } from '../src/types/api';

const DEVELOPER_PATH = `设置 › ${zhCN.settings.sections.diagnostics.label} › ${zhCN.settings.modal.diagnostics.developerTitle}`;

function render(node: JSX.Element, client = new QueryClient()): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('监控页指向设置的路径', () => {
  it('路径中间两段 = 开发者组名 + 开发者选项块名；metrics / otel 都归开发者组，深链解析落开发者组的对应面', () => {
    expect(DEVELOPER_PATH).toBe('设置 › 开发者 › 开发者选项');
    const diagnostics = SETTINGS_SECTIONS.find((section) => section.key === 'diagnostics')!;
    expect(diagnostics.namespaces).toEqual(expect.arrayContaining(['metrics', 'otel']));
    const registry = ['metrics', 'otel'].map((namespace) => ({ namespace, label: namespace, fields: [] }));
    const sections = buildSettingsSections(registry, zhCN.settings);
    expect(resolveSettingsTarget(parseSettingsQuery('/settings?ns=metrics'), sections)).toMatchObject({ section: { key: 'diagnostics' }, namespace: 'metrics' });
    expect(resolveSettingsTarget(parseSettingsQuery('/settings?ns=otel&field=enabled'), sections)).toMatchObject({
      section: { key: 'diagnostics' },
      namespace: 'otel',
      field: 'enabled',
    });
  });

  it('阈值告警：真实路径 + 可点的 /settings?ns=metrics', () => {
    const alert: MetricAlert = { id: 'unit-rtt-p95', severity: 'warning', metric: 'unit_rtt', message: 'unit ACK 往返 P95 超线', value: 812, threshold: 600, firedAt: 0 };
    const html = render(<MetricThresholdAlert alert={alert} />);
    expect(html).toContain('href="/settings?ns=metrics"');
    expect(html).toContain(`「${DEVELOPER_PATH} › 监控」`);
    expect(html).toContain('当前 812ms / 阈值 600ms');
    expect(html).not.toContain('高级 ›');
    expect(html).not.toContain('诊断 ›');
  });

  it('端到端回合：OTel 导出没开时指路「导出开关」一行（/settings?ns=otel&field=enabled）；开着就不提', () => {
    const payload = (enabled: boolean): TurnTraceListPayload => ({
      generatedAt: 0,
      otel: { enabled, serviceName: 'cpm-harness', grafanaBaseUrl: '', tempoDatasourceUid: '' },
      turns: [],
    });
    const seeded = (enabled: boolean): QueryClient => {
      const client = new QueryClient();
      client.setQueryData(['traces', 'turns', 12], payload(enabled));
      return client;
    };
    const off = render(<TurnTracesPanel />, seeded(false));
    expect(off).toContain('href="/settings?ns=otel&amp;field=enabled"');
    expect(off).toContain(`「${DEVELOPER_PATH} › 链路追踪导出（OTel）」`);
    expect(off).not.toContain('高级 ›');
    expect(off).not.toContain('诊断 ›');
    expect(render(<TurnTracesPanel />, seeded(true))).not.toContain('OTel 导出未开启');
  });
});
