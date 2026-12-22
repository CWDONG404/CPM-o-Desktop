/**
 * 体检 o5-standalone 项：standalone 总开关（o5-adapter.standaloneEnabled）× 方言能力对账。
 * - 开关开但方言不支持（semantic-v3 / realtime-plain）→ warn，落到 standaloneEnabled 字段；
 * - 开关开且支持 → ok；
 * - 开关关且不支持（v3 用户的常态）/ 端点未配置 → 这一项不出现，体检面不多一行。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { ConfigFieldDescriptor, ConfigGateway, ConfigNamespaceDescriptor } from '@cpmo/protocol';
import { runPrecheck, type HealthPrecheckItem, type PrecheckLang } from '../src/routes-health';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-precheck-standalone-'));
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

function item(values: Record<string, unknown>, lang: PrecheckLang = 'zh'): HealthPrecheckItem | undefined {
  const items = runPrecheck(
    { config: gateway({ backendWsUrl: WS, generateAudio: false, systemRefAudioPath: '', ttsPromptAudioPath: '', backendToken: 'tok', ...values }), env: {}, dbFile: path.join(tmp, 'harness.db'), dataDir: tmp },
    lang,
  );
  return items.find((entry) => entry.key === 'o5-standalone');
}

describe('体检 · standalone 总开关 × 方言', () => {
  it('开关开 + semantic-v3 / realtime-plain：warn，说明不会发送，落到 standaloneEnabled 字段', () => {
    for (const dialect of ['semantic-v3', 'realtime-plain', '']) {
      const got = item({ dialect, standaloneEnabled: true });
      expect(got?.status).toBe('warn');
      expect(got?.off).toBeUndefined();
      expect(got?.detail).toContain(`当前方言 ${dialect === '' ? 'semantic-v3' : dialect} 不支持 input.standalone`);
      expect(got?.action).toEqual({ label: '去设置', href: '/settings?ns=o5-adapter&field=standaloneEnabled' });
    }
    expect(item({ dialect: 'semantic-v3', standaloneEnabled: true }, 'en')?.detail).toContain('does not support input.standalone');
  });

  it('方言支持 + 开关关：ok + off，提示可开', () => {
      const got = item({ dialect, standaloneEnabled: false });
      expect(got?.detail).toContain('总开关 o5-adapter.standaloneEnabled 关着');
    }
    expect(item({ dialect: 'gpt-live' }, 'en')).toMatchObject({ status: 'ok', off: true });
  });

  it('开关开 + 方言支持：ok（v4 注明只在工具调用开着的会话发）', () => {
    expect(item({ dialect: 'semantic-v4', standaloneEnabled: true })).toMatchObject({ status: 'ok', detail: expect.stringContaining('只在工具调用开着的会话发') });
  });

  it('开关关 + 方言不支持（v3 常态）/ 端点未配置：这一项不出现', () => {
    expect(item({ dialect: 'semantic-v3', standaloneEnabled: false })).toBeUndefined();
    expect(item({ dialect: 'semantic-v3' })).toBeUndefined();
    expect(item({ backendWsUrl: '', dialect: 'semantic-v4', standaloneEnabled: true })).toBeUndefined();
  });
});
