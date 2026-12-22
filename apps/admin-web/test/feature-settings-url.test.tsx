/**
 * 功能页「设置」抽屉的地址读写（components/settings/feature：featureSettingsUrl + useFeatureSettings + featureGroups 的落点）：
 * - 在当前地址上叠加 / 去掉 ?settings= / ?settingsField=，tab 与 hash 原样保留；「去配置」地址相对当前位置（本页抽屉 / 别页抽屉 / 设置弹窗）；
 * - 只开关抽屉的导航不算新的定位请求（能力页锚点 trigger 不变），其余导航（含同一地址再点一次）照常换 trigger；
 * - useFeatureSettings：从地址读 open / focus，openSettings 推一条历史、close 用 replace（useNavigate 换成记录调用的桩，静态渲染里拿到控制器后直接调）；
 * - 落点：常用档字段 → 行高亮；高级 / 锁定档 → 二级弹窗；只给面 / 字段不在面里 → 滚到该组（第一组不滚）。
 * readSettingsParams / withoutSettingsParams / pageSettingsHref 本身在 page-homes.test.ts，这里不重复。
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const navigateSpy = vi.hoisted(() => vi.fn());
vi.mock('react-router-dom', async (importOriginal) => ({ ...(await importOriginal<typeof import('react-router-dom')>()), useNavigate: () => navigateSpy }));

import { closedSettingsHref, localSettingsHref, nextRouteTrigger, settingsHrefFrom, withSettingsParams, type RouteTrigger } from '../src/components/settings/feature/featureSettingsUrl';
import { useFeatureSettings, ownNamespaceOf, type FeatureSettingsController } from '../src/components/settings/feature/useFeatureSettings';
import { availableNamespacesOf, featureFocusPlacement, featureGroupDefs, groupToScroll, type RegistryEntryLike } from '../src/components/settings/feature/featureGroups';
import type { SettingsFeature } from '../src/components/settings/pageHomes';
import { zhCN } from '../src/i18n/messages/zh-CN';

beforeEach(() => navigateSpy.mockReset());

describe('地址叠加 / 去掉 settings 参数', () => {
  it('叠加：保留 tab 等其它参数；换面时去掉旧字段；hash 不丢', () => {
    expect(withSettingsParams('', 'memory')).toBe('?settings=memory');
    expect(withSettingsParams('?tab=agents', 'agent-runner', 'profiles')).toBe('?tab=agents&settings=agent-runner&settingsField=profiles');
    expect(withSettingsParams('?settings=memory&settingsField=l1TokenBudget', 'foreground-memory')).toBe('?settings=foreground-memory');
    const here = { pathname: '/capabilities', search: '?tab=background', hash: '#tool-web_search' };
    expect(localSettingsHref(here, 'brain-tools', 'tavilyApiKey')).toBe('/capabilities?tab=background&settings=brain-tools&settingsField=tavilyApiKey#tool-web_search');
  });

  it('去掉：只摘两个 settings 参数，tab / hash 保留；没有其它参数时不留问号', () => {
    expect(closedSettingsHref({ pathname: '/automation', search: '?tab=perception&settings=perception', hash: '' })).toBe('/automation?tab=perception');
    expect(closedSettingsHref({ pathname: '/memory', search: '?settings=memory&settingsField=namespace', hash: '' })).toBe('/memory');
    expect(closedSettingsHref({ pathname: '/capabilities', search: '?settings=brain-tools', hash: '#tool-shell' })).toBe('/capabilities#tool-shell');
  });

  it('「去配置」相对当前位置：在家 → 当前地址叠加；别的功能页 → 那页抽屉（带家 tab）；不是页内家 → 设置弹窗', () => {
    const memory = { pathname: '/memory', search: '?settings=memory', hash: '' };
    expect(settingsHrefFrom(memory, 'foreground-memory')).toBe('/memory?settings=foreground-memory');
    expect(settingsHrefFrom(memory, 'perception', 'kwsEnabled')).toBe('/automation?tab=perception&settings=perception&settingsField=kwsEnabled');
    expect(settingsHrefFrom(memory, 'brain', 'endpoint')).toBe('/settings?ns=brain&field=endpoint');
    expect(settingsHrefFrom(undefined, 'canvas')).toBe('/canvases?settings=canvas');
  });

  it('本页抽屉管的面：不是本页的（或没给）落本页第一个面', () => {
    expect(ownNamespaceOf('automation', 'rule-gate')).toBe('rule-gate');
    expect(ownNamespaceOf('automation', 'memory')).toBe('perception');
    expect(ownNamespaceOf('capabilities', undefined)).toBe('brain-tools');
  });
});

describe('能力页定位 trigger', () => {
  const at = (key: string, search: string, hash = ''): { key: string; pathname: string; search: string; hash: string } => ({ key, pathname: '/capabilities', search, hash });

  it('只开关抽屉（settings 参数变、其余不变）沿用上一次的 trigger；同 key 再算原样返回', () => {
    const first = nextRouteTrigger(undefined, at('k1', '?tab=background', '#tool-shell'));
    expect(first.trigger).toBe('k1');
    expect(nextRouteTrigger(first, at('k1', '?tab=background', '#tool-shell'))).toBe(first);
    const opened = nextRouteTrigger(first, at('k2', '?tab=background&settings=brain-tools&settingsField=tavilyApiKey', '#tool-shell'));
    expect(opened.trigger).toBe('k1');
    const closed = nextRouteTrigger(opened, at('k3', '?tab=background', '#tool-shell'));
    expect(closed.trigger).toBe('k1');
  });

  it('真导航照常换 trigger：同一地址再点一次、换 tab、换锚点', () => {
    let state: RouteTrigger = nextRouteTrigger(undefined, at('k1', '?tab=background', '#tool-shell'));
    state = nextRouteTrigger(state, at('k2', '?tab=background', '#tool-shell'));
    expect(state.trigger).toBe('k2');
    state = nextRouteTrigger(state, at('k3', '?tab=mcp'));
    expect(state.trigger).toBe('k3');
    // 打开抽屉沿用；抽屉开着时换锚点（不是只开关抽屉）算新的定位请求
    state = nextRouteTrigger(state, at('k4', '?tab=mcp&settings=brain-tools'));
    expect(state.trigger).toBe('k3');
    state = nextRouteTrigger(state, at('k5', '?tab=mcp&settings=brain-tools', '#tool-mcp_gh_search'));
    expect(state.trigger).toBe('k5');
  });
});

describe('useFeatureSettings', () => {
  function controllerAt(entry: string, feature: SettingsFeature): FeatureSettingsController {
    let captured: FeatureSettingsController | undefined;
    function Probe() {
      captured = useFeatureSettings(feature);
      return null;
    }
    renderToStaticMarkup(
      <MemoryRouter initialEntries={[entry]}>
        <Probe />
      </MemoryRouter>,
    );
    if (captured === undefined) throw new Error('probe did not render');
    return captured;
  }

  it('从地址读 open / focus：没参数关着；本页的面带字段；别页的面落本页第一个面、字段丢掉', () => {
    expect(controllerAt('/memory', 'memory')).toMatchObject({ open: false, focus: undefined });
    expect(controllerAt('/memory?settings=memory&settingsField=l1TokenBudget', 'memory')).toMatchObject({ open: true, focus: { namespace: 'memory', field: 'l1TokenBudget' } });
    expect(controllerAt('/automation?tab=perception&settings=brain-tools&settingsField=x', 'automation')).toMatchObject({ open: true, focus: { namespace: 'perception' } });
  });

  it('openSettings 推一条历史（叠加参数、保留 tab 与 hash）；close 用 replace 去掉参数', () => {
    const settings = controllerAt('/capabilities?tab=agents#agents', 'capabilities');
    settings.openSettings('agent-runner', 'maxConcurrent');
    expect(navigateSpy).toHaveBeenLastCalledWith('/capabilities?tab=agents&settings=agent-runner&settingsField=maxConcurrent#agents');
    settings.openSettings();
    expect(navigateSpy).toHaveBeenLastCalledWith('/capabilities?tab=agents&settings=brain-tools#agents');
    // 不是本页的面：落本页第一个面，字段丢掉
    settings.openSettings('memory', 'l1TokenBudget');
    expect(navigateSpy).toHaveBeenLastCalledWith('/capabilities?tab=agents&settings=brain-tools#agents');
    expect(settings.hrefFor('tool-registry')).toBe('/capabilities?tab=agents&settings=tool-registry#agents');
    const open = controllerAt('/automation?tab=perception&settings=perception', 'automation');
    open.close();
    expect(navigateSpy).toHaveBeenLastCalledWith('/automation?tab=perception', { replace: true });
  });
});

describe('抽屉的分组与落点', () => {
  const field = (key: string, tier: 'common' | 'advanced' | 'locked') => ({ key, uiHint: { tier } });
  const REGISTRY: RegistryEntryLike[] = [
    { namespace: 'perception', fields: [field('kwsEnabled', 'common'), field('faceHitThreshold', 'advanced')] },
    { namespace: 'rule-gate', fields: [field('enabled', 'common')] },
    { namespace: 'brain-tools', fields: [field('tavilyApiKey', 'common')] },
    { namespace: 'agent-runner', fields: [field('profiles', 'advanced'), field('maxConcurrent', 'common')] },
  ];

  it('只出注册表里有的面（契约顺序）；能力页三个面带附注', () => {
    expect(availableNamespacesOf('automation', REGISTRY)).toEqual(['perception', 'rule-gate']);
    expect(availableNamespacesOf('capabilities', REGISTRY)).toEqual(['brain-tools', 'agent-runner']);
    expect(availableNamespacesOf('canvas', REGISTRY)).toEqual([]);
    const groups = featureGroupDefs(['brain-tools', 'agent-runner', 'tool-registry'], zhCN.pageSettings);
    expect(groups.map((group) => group.note)).toEqual([zhCN.pageSettings.notes.brainTools, zhCN.pageSettings.notes.agentRunner, zhCN.pageSettings.notes.toolRegistry]);
    expect(featureGroupDefs(['memory'], zhCN.pageSettings)).toEqual([{ namespace: 'memory' }]);
  });

  it('常用档 → 行高亮；高级档 → 二级弹窗（常用档看整面、高级档只看高级档）并滚到该组；只给面 → 滚到该组，第一组不滚', () => {
    const automation = ['perception', 'rule-gate'];
    expect(featureFocusPlacement({ namespace: 'perception', field: 'kwsEnabled' }, automation, REGISTRY)).toEqual({ kind: 'pane', focus: { namespace: 'perception', field: 'kwsEnabled' } });
    const advanced = featureFocusPlacement({ namespace: 'perception', field: 'faceHitThreshold' }, automation, REGISTRY);
    expect(advanced).toEqual({ kind: 'advanced', namespace: 'perception', field: 'faceHitThreshold', tier: 'advanced' });
    expect(groupToScroll(advanced, automation)).toBeUndefined();
    const ruleGate = featureFocusPlacement({ namespace: 'rule-gate' }, automation, REGISTRY);
    expect(ruleGate).toEqual({ kind: 'group', namespace: 'rule-gate' });
    expect(groupToScroll(ruleGate, automation)).toBe('rule-gate');
    const capabilities = ['brain-tools', 'agent-runner'];
    const profiles = featureFocusPlacement({ namespace: 'agent-runner', field: 'profiles' }, capabilities, REGISTRY);
    expect(profiles).toEqual({ kind: 'advanced', namespace: 'agent-runner', field: 'profiles', tier: 'advanced' });
    expect(groupToScroll(profiles, capabilities)).toBe('agent-runner');
    // 字段不在面里 → 只落该组；面不在本页渲染的组里 → 没有落点
    expect(featureFocusPlacement({ namespace: 'agent-runner', field: 'nope' }, capabilities, REGISTRY)).toEqual({ kind: 'group', namespace: 'agent-runner' });
    expect(featureFocusPlacement({ namespace: 'tool-registry' }, capabilities, REGISTRY)).toBeUndefined();
    expect(groupToScroll(featureFocusPlacement({ namespace: 'agent-runner', field: 'maxConcurrent' }, capabilities, REGISTRY), capabilities)).toBeUndefined();
  });
});
