/**
 * 链路追踪导出的缺省是「关、且没有去处」——这是一条隐私约束，不只是默认值：
 * - 新库种下 enabled=false、otlpEndpoint 与 grafanaBaseUrl 留空，开箱不向任何地址发 span；
 * - 老库里用户自己开过的（version>1 的 true）保持开，不被缺省改回去；
 * - 配置文件 / 预置配置写了就以它为准（部署方按需开启的路径）；
 * - 开关开着但端点留空时仍然不导出（没有收集器就没有去处）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as otelPlugin from '../src/plugins/otel';
import { otelConfigSpec } from '../src/plugins/otel';

const contexts: Context[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const tick = () => new Promise((resolve) => setImmediate(resolve));

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

interface SeedRow {
  key: string;
  value: unknown;
  version: number;
}

async function boot(
  options: { seedRows?: SeedRow[]; configFile?: string; dbPath?: string; exporter?: InMemorySpanExporter } = {},
): Promise<Context> {
  const ctx = new Context();
  if (options.configFile !== undefined) ctx.configFile = options.configFile;
  ctx.plugin(SqliteService, { path: options.dbPath ?? MEMORY_DB });
  ctx.plugin(AgentBusService);
  await ctx.start();
  for (const row of options.seedRows ?? []) {
    ctx.sqlite.db
      .prepare('INSERT INTO configs (namespace, key, value_json, version, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('otel', row.key, JSON.stringify(row.value), row.version, Date.now());
  }
  ctx.plugin(configCenterPlugin);
  await tick();
  ctx.plugin(
    otelPlugin,
    options.exporter !== undefined ? { exporterFactory: () => options.exporter as InMemorySpanExporter } : {},
  );
  await tick();
  if (!ctx.otel) throw new Error('otel plugin failed to load');
  contexts.push(ctx);
  return ctx;
}

describe('otel / 缺省关闭、不内置收集器地址', () => {
  it('注册表缺省：enabled=false，两个地址留空（不内置任何观测后端）', () => {
    expect(otelConfigSpec.defaults.enabled).toBe(false);
    expect(otelConfigSpec.defaults.otlpEndpoint).toBe('');
    expect(otelConfigSpec.defaults.grafanaBaseUrl).toBe('');
    // 留空 = 未配置：照模板落盘的空串不应遮住设置页 / 环境变量里的值
    expect(otelConfigSpec.blankMeansUnset).toContain('otlpEndpoint');
  });

  it('缺省不含任何写死的主机名（开箱不向任何地址发 span）', () => {
    const texts = [
      otelConfigSpec.defaults.otlpEndpoint,
      otelConfigSpec.defaults.grafanaBaseUrl,
      otelConfigSpec.description ?? '',
      ...Object.values(otelConfigSpec.uiHints).flatMap((hint) => [hint.label ?? '', hint.help ?? '']),
    ];
    for (const text of texts) {
      expect(text, text).not.toMatch(/https?:\/\/[a-z0-9.-]*\.[a-z]{2,}/i);
      expect(text, text).not.toMatch(/\d{1,3}(\.\d{1,3}){3}/);
    }
  });

  it('新库：种下 enabled=false（v1），没有迁移把它改回开', async () => {
    const ctx = await boot();
    expect(ctx.otel.config.enabled).toBe(false);
    expect(ctx.otel.config.otlpEndpoint).toBe('');
    expect(ctx.configCenter.dbVersion('otel', 'enabled')).toBe(1);
  });

  it('用户自己开过的（v2 true）保持开，不被缺省改回关', async () => {
    const ctx = await boot({ seedRows: [{ key: 'enabled', value: true, version: 2 }] });
    expect(ctx.otel.config.enabled).toBe(true);
    expect(ctx.configCenter.dbVersion('otel', 'enabled')).toBe(2);
  });

  it('配置文件写了就以它为准（部署方预置开启的路径）', async () => {
    const file = path.join(tempDir('cpm-otel-cfg-'), 'config.json');
    fs.writeFileSync(file, JSON.stringify({ otel: { enabled: true, otlpEndpoint: 'https://collector.example.com:4318' } }));
    const ctx = await boot({ configFile: file });
    expect(ctx.otel.config.enabled).toBe(true);
    expect(ctx.otel.config.otlpEndpoint).toBe('https://collector.example.com:4318');
  });

  it('配置文件把端点写成空串 = 没提供（不遮住库里 / 环境变量里的值）', async () => {
    const file = path.join(tempDir('cpm-otel-blank-'), 'config.json');
    fs.writeFileSync(file, JSON.stringify({ otel: { otlpEndpoint: '' } }));
    const ctx = await boot({ configFile: file, seedRows: [{ key: 'otlpEndpoint', value: 'https://collector.example.com:4318', version: 2 }] });
    expect(ctx.otel.config.otlpEndpoint).toBe('https://collector.example.com:4318');
  });

  it('开关开着但端点留空：仍然不导出（没有收集器就没有去处）', async () => {
    const ctx = await boot();
    ctx.configCenter.set('otel', 'enabled', true);
    await tick();
    expect(ctx.otel.config.enabled).toBe(true);
    expect(ctx.otel.config.otlpEndpoint).toBe('');
    // 没注入 exporter：真要导出会去建 OTLP exporter 并访问 '/v1/traces'，这里必须短路掉
    ctx.otel.exportConnection({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), sessionId: 's1', startedAt: Date.now() - 10, endedAt: Date.now() });
    await ctx.otel.flush();
  });

  it('开关开着 + 自带 exporter：照常导出（端点留空不影响注入的 exporter）', async () => {
    const exporter = new InMemorySpanExporter();
    const ctx = await boot({ exporter });
    ctx.configCenter.set('otel', 'enabled', true);
    await tick();
    ctx.otel.exportConnection({ traceId: 'c'.repeat(32), spanId: 'd'.repeat(16), sessionId: 's1', startedAt: Date.now() - 10, endedAt: Date.now() });
    await ctx.otel.flush();
    expect(exporter.getFinishedSpans()).toHaveLength(1);
  });
});
