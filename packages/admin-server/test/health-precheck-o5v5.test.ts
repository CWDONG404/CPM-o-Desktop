/**
 * 体检 o5-adapter 项 × semantic-v5：
 * - 开启生成音频且未选音色、未填旧参考音频时就绪，显示实际协议；
 * - 忽略旧协议遗留的不可用音色 / 旧参考音频字段，但仍要求端点。
 * 依赖 core 已构建（dist），与 e2e 同前提。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { ConfigFieldDescriptor, ConfigGateway, ConfigNamespaceDescriptor } from '@cpmo/protocol';
import { runPrecheck, type HealthPrecheckItem, type PrecheckLang } from '../src/routes-health';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-precheck-o5v5-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const WS = 'wss://realtime.example.com:7029/e/demo-endpoint/v1/realtime?mode=audio';

function gateway(values: Record<string, unknown>): ConfigGateway {
  const fields: ConfigFieldDescriptor[] = Object.entries(values).map(([key, value]) => ({
    key,
    kind: typeof value === 'boolean' ? 'boolean' : 'string',
    defaultValue: value,
    value,
    uiHint: { label: key, tier: 'common' },
  }));
  const all: ConfigNamespaceDescriptor[] = [{ namespace: 'o5-adapter', label: 'o5-adapter', version: 1, fields }];
  return { describeAll: () => all, describe: (namespace: string) => all.find((entry) => entry.namespace === namespace) } as unknown as ConfigGateway;
}

function o5Item(values: Record<string, unknown>, lang: PrecheckLang = 'zh'): HealthPrecheckItem {
  const items = runPrecheck(
    { config: gateway({ backendWsUrl: WS, generateAudio: true, ...values }), env: {}, dbFile: path.join(tmp, 'harness.db'), dataDir: tmp },
    lang,
  );
  const item = items.find((entry) => entry.key === 'o5-adapter');
  if (item === undefined) throw new Error('missing o5-adapter item');
  return item;
}

describe('体检 · semantic-v5 模型音色', () => {
  it('开启生成音频且未选音色时就绪，显示实际协议', () => {
    const item = o5Item({ dialect: 'semantic-v5', refAudioLang: 'zh' });
    expect(item).toMatchObject({ status: 'ok', detail: `端点 ${WS}（方言 semantic-v5）`, action: { href: '/settings?ns=o5-adapter' } });
  });

  it('仍要求端点；英文文案跟随 Accept-Language', () => {
    const values = { dialect: 'semantic-v5', voice: 'builtin:missing.wav' };
    expect(o5Item(values, 'en')).toMatchObject({ status: 'ok', detail: `Endpoint ${WS} (dialect semantic-v5)` });
    expect(o5Item({ ...values, backendWsUrl: '' })).toMatchObject({ status: 'fail', action: { href: '/settings?ns=o5-adapter&field=backendWsUrl' } });
  });
});
