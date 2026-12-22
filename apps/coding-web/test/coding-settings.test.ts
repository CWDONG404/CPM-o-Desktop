/**
 * coding 前台设置页的纯逻辑：表单初值来自各配置面、只写改了的键（锁定键跳过）、档位覆盖表只改 enabled、适配器状态一句话。
 */
import { describe, expect, it } from 'vitest';
import type { AgentCliStatus, ConfigNamespaceDescriptor } from '@cpmo/protocol';
import { adapterLine, anyWarmupRunning, binPathEditable, binPathOverride, changedValues, checkBinPath, fieldOf, initialValues, withProfileBinPath, withProfileEnabled } from '../src/components/coding/codingSettings';
import { getMessages } from '../src/i18n/messages';

const words = getMessages('zh-CN').coding.settings.agents;

function ns(namespace: string, fields: Array<{ key: string; value: unknown; source?: 'file' | 'db' | 'default' }>): ConfigNamespaceDescriptor {
  return {
    namespace,
    label: namespace,
    version: 1,
    fields: fields.map((field) => ({ key: field.key, kind: 'string', defaultValue: null, value: field.value, ...(field.source !== undefined ? { source: field.source } : {}), uiHint: { label: field.key } })),
  } as ConfigNamespaceDescriptor;
}

function agent(extra: Partial<AgentCliStatus> = {}): AgentCliStatus {
  return {
    name: 'claude',
    driver: 'claude',
    label: 'Claude Code',
    enabled: true,
    builtin: true,
    isDefault: true,
    binPath: 'claude',
    mode: 'acp',
    modeExplicit: false,
    approvals: true,
    questions: 'mcp',
    modeSummary: '',
    viaNpx: true,
    found: true,
    installHint: '',
    adapter: { spec: 'x@0.85.0', version: '0.85.0', cached: false, downloadMb: 130 },
    ...extra,
  } as AgentCliStatus;
}

describe('coding 设置：表单读写', () => {
  const descriptors = {
    'coding-agent': ns('coding-agent', [
      { key: 'enabled', value: true },
      { key: 'sessionReuseMinutes', value: 240 },
      { key: 'summaryMaxChars', value: 80, source: 'file' },
      { key: 'currentWorkspaceId', value: 'ws_1' },
    ]),
    permission: ns('permission', [{ key: 'tier', value: 'standard' }]),
  };

  it('初值只取本页管的键（currentWorkspaceId 不进表单）；没读到的配置面给空对象', () => {
    const initial = initialValues(descriptors);
    expect(initial['coding-agent']).toEqual({ enabled: true, sessionReuseMinutes: 240, summaryMaxChars: 80 });
    expect(initial.permission).toEqual({ tier: 'standard' });
    expect(initial['o5-adapter']).toEqual({});
    expect(fieldOf(descriptors['coding-agent'], 'summaryMaxChars')).toEqual({ value: 80, locked: true });
  });

  it('只写改了的键，按配置面分组；没改的配置面不发；配置文件锁定的键跳过', () => {
    const initial = initialValues(descriptors);
    const after = {
      ...initial,
      'coding-agent': { ...initial['coding-agent'], sessionReuseMinutes: 0, summaryMaxChars: 120 },
      'o5-adapter': { standaloneEnabled: true },
    };
    const locked = (namespace: string, key: string): boolean => fieldOf(descriptors[namespace as keyof typeof descriptors], key)?.locked === true;
    expect(changedValues(initial, after, locked)).toEqual({ 'coding-agent': { sessionReuseMinutes: 0 }, 'o5-adapter': { standaloneEnabled: true } });
    expect(changedValues(initial, initial)).toEqual({});
  });

  it('启停档位：只改该档位的 enabled，其余档位与字段保留；非对象当空表', () => {
    const current = { claude: { enabled: true, model: 'opus' }, dsh: { binPath: '/x/dsh' } };
    expect(withProfileEnabled(current, 'dsh', true)).toEqual({ claude: { enabled: true, model: 'opus' }, dsh: { binPath: '/x/dsh', enabled: true } });
    expect(withProfileEnabled(undefined, 'codex', true)).toEqual({ codex: { enabled: true } });
    expect(withProfileEnabled(['bad'], 'codex', false)).toEqual({ codex: { enabled: false } });
  });
});

describe('coding 设置：适配器状态', () => {
  it('不走适配器的档位没有这一行；没缓存 / 缓存坏了 / 已缓存 / 下载中 / 失败各一句', () => {
    expect(adapterLine(agent({ viaNpx: false }), words)).toBeUndefined();
    expect(adapterLine(agent(), words)).toEqual({ tone: 'warn', text: words.adapterMissing(130) });
    expect(adapterLine(agent({ adapter: { spec: 'x', version: '0.85.0', cached: false, downloadMb: 130, problem: '缓存目录不完整' } }), words)?.text).toContain('缓存目录不完整');
    expect(adapterLine(agent({ adapter: { spec: 'x', version: '0.85.0', cached: true, downloadMb: 130 } }), words)).toEqual({ tone: 'ok', text: words.adapterCached('0.85.0') });
    const running = agent({ adapter: { spec: 'x', version: '0.85.0', cached: false, downloadMb: 130, warmup: { state: 'running', phase: 'downloading', percent: 42, startedAt: 0 } } });
    expect(adapterLine(running, words)).toEqual({ tone: 'busy', text: words.warming(42) });
    expect(anyWarmupRunning([agent(), running])).toBe(true);
    const failed = agent({ adapter: { spec: 'x', version: '0.85.0', cached: false, downloadMb: 130, warmup: { state: 'failed', startedAt: 0, message: '网络不通' } } });
    expect(adapterLine(failed, words)).toEqual({ tone: 'error', text: `${words.warmupFailed}：网络不通` });
  });
});

describe('coding 设置：指定可执行文件', () => {
  it('写 / 清 binPath 只动这一项；清空后档位没别的字段就整条去掉；读出已写的路径', () => {
    const current = { dsh: { enabled: true }, grok: { binPath: '/x/grok' } };
    expect(withProfileBinPath(current, 'dsh', '/opt/homebrew/bin/dsh')).toEqual({ dsh: { enabled: true, binPath: '/opt/homebrew/bin/dsh' }, grok: { binPath: '/x/grok' } });
    expect(withProfileBinPath(current, 'grok', undefined)).toEqual({ dsh: { enabled: true } });
    expect(withProfileBinPath({ dsh: { enabled: true, binPath: '/a' } }, 'dsh', undefined)).toEqual({ dsh: { enabled: true } });
    expect(binPathOverride(current, 'grok')).toBe('/x/grok');
    expect(binPathOverride(current, 'dsh')).toBeUndefined();
    expect(binPathOverride(undefined, 'dsh')).toBeUndefined();
  });

  it('只收绝对路径或命令名；~ 与相对路径给原因', () => {
    expect(checkBinPath('  /opt/homebrew/bin/dsh ')).toEqual({ ok: true, value: '/opt/homebrew/bin/dsh' });
    expect(checkBinPath('dsh')).toEqual({ ok: true, value: 'dsh' });
    expect(checkBinPath('C:\\Tools\\dsh.cmd')).toEqual({ ok: true, value: 'C:\\Tools\\dsh.cmd' });
    expect(checkBinPath('~/.local/bin/dsh')).toEqual({ ok: false, reason: 'tilde' });
    expect(checkBinPath('bin/dsh')).toEqual({ ok: false, reason: 'relative' });
    expect(checkBinPath('   ')).toEqual({ ok: false, reason: 'empty' });
  });

  it('经 npx 适配器启动的档位（claude / codex 默认）不给改路径', () => {
    expect(binPathEditable(agent({ viaNpx: true }))).toBe(false);
    expect(binPathEditable(agent({ name: 'dsh', driver: 'dsh', viaNpx: false, adapter: undefined }))).toBe(true);
  });
});
