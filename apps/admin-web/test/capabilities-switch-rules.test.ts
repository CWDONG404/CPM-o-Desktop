/**
 * 能力页「一个工具一个主开关」规则（components/capabilities/toolSwitchRules.ts，设计 §2.1 / §2.2）：
 * - 前台：内建（有 configKey）= o5-adapter 原生键；热注册投影 = 前台层；直调 = 清单成员；
 * - 后台：内建有 brain-tools 键 = 原生键（含共用键 todo_list → todoEnabled、后台层被关时 switchKey='switchOverrides' 的兜底），否则 = 后台层；MCP / 热注册 = 后台层；
 * - 层被单独关掉的提示（含三层没取到时前台内建按 configuredEnabled / enabled 推断）；
 * - 可用性显示口径、「去配置」地址（能力页自己的配置面 → 本页设置抽屉；相对当前位置时不换 tab、不丢 hash）、定义体积缩写。
 */
import { describe, expect, it } from 'vitest';
import {
  availabilityView,
  backgroundMainSwitch,
  brainNativeKeyOf,
  configHref,
  foregroundMainSwitch,
  formatChars,
  heavyDefinition,
  layerOverridden,
} from '../src/components/capabilities/toolSwitchRules';

describe('主开关取值', () => {
  it('前台：内建有 configKey → o5-adapter 原生键；内建没键 / 热注册 → 前台层；直调 → 清单', () => {
    expect(foregroundMainSwitch({ source: 'builtin', configKey: 'calculateEnabled' })).toEqual({ kind: 'native', namespace: 'o5-adapter', key: 'calculateEnabled', layer: 'frontend' });
    expect(foregroundMainSwitch({ source: 'builtin' })).toEqual({ kind: 'layer', layer: 'frontend' });
    expect(foregroundMainSwitch({ source: 'dynamic' })).toEqual({ kind: 'layer', layer: 'frontend' });
    expect(foregroundMainSwitch({ source: 'direct', configKey: 'ignored' })).toEqual({ kind: 'direct', layer: 'frontend' });
  });

  it('后台：brain-tools 原生键（接口给的已知键 > 代表工具反查）；其余 → 后台层', () => {
    expect(brainNativeKeyOf({ name: 'shell', source: 'builtin', switchKey: 'shellEnabled' })).toBe('shellEnabled');
    expect(brainNativeKeyOf({ name: 'todo_list', source: 'builtin', switchKey: 'todoEnabled' })).toBe('todoEnabled');
    expect(brainNativeKeyOf({ name: 'find_tools', source: 'builtin' })).toBe('findToolsEnabled');
    // brain.subtaskEnabled 关时接口给的是别的配置面的键：仍按代表工具反查到 brain-tools 键
    expect(brainNativeKeyOf({ name: 'run_subtask', source: 'builtin', switchKey: 'subtaskEnabled' })).toBe('runSubtaskEnabled');
    expect(brainNativeKeyOf({ name: 'ask_user', source: 'builtin', switchKey: 'switchOverrides' })).toBeUndefined();
    expect(brainNativeKeyOf({ name: 'mcp_x_y', source: 'mcp', switchKey: 'switchOverrides' })).toBeUndefined();
    expect(brainNativeKeyOf({ name: 'calculate', source: 'dynamic' })).toBeUndefined();
    expect(backgroundMainSwitch({ name: 'web_search', source: 'builtin', switchKey: 'webSearchEnabled' })).toEqual({ kind: 'native', namespace: 'brain-tools', key: 'webSearchEnabled', layer: 'background' });
    expect(backgroundMainSwitch({ name: 'show_canvas', source: 'builtin' })).toEqual({ kind: 'layer', layer: 'background' });
    expect(backgroundMainSwitch({ name: 'mcp_x_y', source: 'mcp' })).toEqual({ kind: 'layer', layer: 'background' });
  });

  it('层被单独关掉：主开关是层本身不算；有三层数据看那一层；没有时前台内建按 configuredEnabled && !enabled 推断', () => {
    const native = foregroundMainSwitch({ source: 'builtin', configKey: 'searchEnabled' });
    const direct = foregroundMainSwitch({ source: 'direct' });
    const layer = foregroundMainSwitch({ source: 'dynamic' });
    expect(layerOverridden(native, { frontend: false, background: true })).toBe(true);
    expect(layerOverridden(native, { frontend: true, background: false })).toBe(false);
    expect(layerOverridden(direct, { frontend: false, background: true })).toBe(true);
    expect(layerOverridden(layer, { frontend: false, background: true })).toBe(false);
    expect(layerOverridden(native, undefined, { configuredEnabled: true, enabled: false })).toBe(true);
    expect(layerOverridden(native, undefined, { configuredEnabled: false, enabled: false })).toBe(false);
    expect(layerOverridden(direct, undefined, { configuredEnabled: true, enabled: false })).toBe(false);
    const background = backgroundMainSwitch({ name: 'shell', source: 'builtin', switchKey: 'shellEnabled' });
    expect(layerOverridden(background, { frontend: true, background: false })).toBe(true);
  });
});

describe('可用性 / 去配置 / 定义体积', () => {
  it('ok → 点；缺密钥 / 不可用 → tag + 去配置；brain-tools 或后台层停用 → 不另标；别的配置面停用 → 灰 tag + 去配置', () => {
    expect(availabilityView({ status: 'ok', detail: '已注册' })).toEqual({ kind: 'ok', detail: '已注册' });
    expect(availabilityView({ status: 'missing_key', detail: '缺 Key', config: { namespace: 'brain-tools', key: 'tavilyApiKey' } })).toEqual({
      kind: 'missing_key',
      detail: '缺 Key',
      href: '/capabilities?tab=background&settings=brain-tools&settingsField=tavilyApiKey',
    });
    expect(availabilityView({ status: 'unavailable', detail: '无头环境' })).toEqual({ kind: 'unavailable', detail: '无头环境' });
    expect(availabilityView({ status: 'disabled', detail: '已停用（brain-tools 开关）', config: { namespace: 'brain-tools', key: 'shellEnabled' } }).kind).toBe('switched_off');
    expect(availabilityView({ status: 'disabled', detail: 'x', config: { namespace: 'brain-tools', key: 'switchOverrides' } }).kind).toBe('switched_off');
    expect(availabilityView({ status: 'disabled', detail: '子任务总开关关', config: { namespace: 'brain', key: 'subtaskEnabled' } })).toEqual({
      kind: 'external_off',
      detail: '子任务总开关关',
      href: '/settings?ns=brain&field=subtaskEnabled',
    });
  });

  it('去配置：能力页自己的面 → 本页设置抽屉（落该面的家 tab）；字段归能力页管时只带面（不绕回来）；别的面 → 设置弹窗；没有 config → undefined', () => {
    expect(configHref({ namespace: 'brain-tools', key: 'webSearchEnabled' })).toBe('/capabilities?tab=background&settings=brain-tools');
    expect(configHref({ namespace: 'agent-runner' })).toBe('/capabilities?tab=agents&settings=agent-runner');
    expect(configHref({ namespace: 'agent-runner', key: 'profiles' })).toBe('/capabilities?tab=agents&settings=agent-runner&settingsField=profiles');
    expect(configHref({ namespace: 'brain', key: 'subtaskEnabled' })).toBe('/settings?ns=brain&field=subtaskEnabled');
    expect(configHref(undefined)).toBeUndefined();
  });

  it('去配置相对当前位置：已在能力页 → 当前地址叠加 ?settings=（tab 与 #tool-<name> 原样保留）；别的页面 → 家 tab', () => {
    const here = { pathname: '/capabilities', search: '?tab=foreground', hash: '#tool-web_search' };
    expect(configHref({ namespace: 'brain-tools', key: 'tavilyApiKey' }, here)).toBe('/capabilities?tab=foreground&settings=brain-tools&settingsField=tavilyApiKey#tool-web_search');
    expect(availabilityView({ status: 'disabled', detail: '子智能体关', config: { namespace: 'agent-runner', key: 'enabled' } }, here)).toEqual({
      kind: 'external_off',
      detail: '子智能体关',
      href: '/capabilities?tab=foreground&settings=agent-runner&settingsField=enabled#tool-web_search',
    });
    expect(configHref({ namespace: 'brain', key: 'subtaskEnabled' }, here)).toBe('/settings?ns=brain&field=subtaskEnabled');
    expect(configHref({ namespace: 'tool-registry' }, { pathname: '/tasks', search: '', hash: '' })).toBe('/capabilities?tab=dynamic&settings=tool-registry');
  });

  it('定义体积：> 3000 字符才标；缩写 8.2k / 12k', () => {
    expect(formatChars(999)).toBe('999');
    expect(formatChars(8_200)).toBe('8.2k');
    expect(formatChars(3_000)).toBe('3k');
    expect(formatChars(12_345)).toBe('12k');
    expect(heavyDefinition(3_000)).toBeUndefined();
    expect(heavyDefinition(3_001)).toBe('3k');
    expect(heavyDefinition(8_249)).toBe('8.2k');
    expect(heavyDefinition(undefined)).toBeUndefined();
  });
});
