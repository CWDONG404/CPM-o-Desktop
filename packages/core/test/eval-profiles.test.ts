/**
 * 评测 / 运行档位纯函数：mergeEvalProfiles 合并 / 覆盖 / 非法条目、resolveEvalProfile、
 * profile-surface 的工具面裁剪 / frontendTools 解析 / 直调回填正文。
 */
import { describe, expect, it } from 'vitest';
import type { ToolDefinition } from '@cpmo/protocol';
import {
  DEFAULT_EVAL_PROFILES,
  PURE_LOCAL_FOREGROUND_TOOLS,
  mergeEvalProfiles,
  resolveEvalProfile,
  type EvalProfile,
} from '../src/plugins/interaction-bridge/eval-profiles';
import {
  BACKEND_DISABLED_BACKFILL,
  DIRECT_TOOL_SHOWN_NOTE,
  backendDisabled,
  directToolBackfillText,
  parseDirectToolArgs,
  resolveFrontendToolDefinitions,
  resolveProfileSurface,
} from '../src/plugins/interaction-bridge/profile-surface';

const tool = (name: string): ToolDefinition => ({
  type: 'function',
  function: { name, description: `${name} desc`, parameters: { type: 'object', properties: {} } },
});

describe('mergeEvalProfiles', () => {
  it('缺省只有三个内置档位，顺序 full / frontend-only / duplex-only，frontendTools 为独立副本', () => {
    const profiles = mergeEvalProfiles(undefined);
    expect(profiles.map((profile) => profile.name)).toEqual(['full', 'frontend-only', 'duplex-only']);
    expect(profiles.map((profile) => profile.mode)).toEqual(['full', 'frontend-only', 'duplex-only']);
    profiles[0]!.frontendTools.push('x');
    expect(DEFAULT_EVAL_PROFILES[0]!.frontendTools).toEqual([]);
  });

  it('同名条目覆盖默认档位（位置不变），其余按配置顺序追加；frontendTools 去重去空白', () => {
    const profiles = mergeEvalProfiles([
      { name: 'eval-a', mode: 'full', frontendTools: ['read_web'] },
      { name: 'frontend-only', mode: 'frontend-only', frontendTools: [' web_search', 'web_search', '', '  '], description: '自定义' },
    ]);
    expect(profiles.map((profile) => profile.name)).toEqual(['full', 'frontend-only', 'duplex-only', 'eval-a']);
    expect(profiles[1]).toEqual({ name: 'frontend-only', mode: 'frontend-only', frontendTools: ['web_search'], description: '自定义' });
    expect(profiles[3]!.frontendTools).toEqual(['read_web']);
  });

  it('非法条目跳过：坏名字 / 未知 mode / 非数组 frontendTools / 空 taskPrompt 不落字段', () => {
    const profiles = mergeEvalProfiles([
      { name: 'Bad Name', mode: 'full' },
      { name: 'ok', mode: 'nope' as never },
      // @ts-expect-error 配置文件里可能写错类型
      { name: 'loose', mode: 'full', frontendTools: 'web_search', taskPrompt: '   ' },
    ]);
    expect(profiles.map((profile) => profile.name)).toEqual(['full', 'frontend-only', 'duplex-only', 'loose']);
    expect(profiles[3]).toEqual({ name: 'loose', mode: 'full', frontendTools: [] });
  });

  it('resolveEvalProfile：缺省 / 空串 = full；未知返回 undefined（不回落）', () => {
    const profiles = mergeEvalProfiles([{ name: 'x', mode: 'duplex-only' }]);
    expect(resolveEvalProfile(profiles, undefined)?.name).toBe('full');
    expect(resolveEvalProfile(profiles, '  ')?.name).toBe('full');
    expect(resolveEvalProfile(profiles, 'x')?.mode).toBe('duplex-only');
    expect(resolveEvalProfile(profiles, 'nope')).toBeUndefined();
  });
});

describe('profile-surface', () => {
  const standard = ['calculate', 'show_card', 'delegate_task', 'web_search', 'get_client_location', 'get_current_time', 'card_event', 'map_search'];
  const standardNames = new Set(standard);
  const brainTable: Record<string, ToolDefinition> = { web_search: tool('web_search'), calculate: tool('calculate'), read_web: tool('read_web') };
  const brainDefinition = (name: string): ToolDefinition | undefined => brainTable[name];

  it('backendDisabled：frontend-only / duplex-only 为真，full 为假', () => {
    expect(backendDisabled({ name: 'a', mode: 'full', frontendTools: [] })).toBe(false);
    expect(backendDisabled({ name: 'a', mode: 'frontend-only', frontendTools: [] })).toBe(true);
    expect(backendDisabled({ name: 'a', mode: 'duplex-only', frontendTools: [] })).toBe(true);
  });

  it('resolveFrontendToolDefinitions：同名标准工具不重复追加，brain 表里的追加，找不到的进 missing', () => {
    const profile: EvalProfile = { name: 'p', mode: 'frontend-only', frontendTools: ['web_search', 'read_web', 'delegate_task', 'ghost'] };
    const resolved = resolveFrontendToolDefinitions(profile, standardNames, brainDefinition);
    expect(resolved.appended.map((item) => item.function.name)).toEqual(['read_web']);
    expect([...resolved.resolved]).toEqual(['web_search', 'read_web']);
    // delegate_task 是标准前台工具但不在 brain 工具表：frontendTools 里写它等于写错，必须跳过（否则 frontend-only 被开后门）
    expect(resolved.missing).toEqual(['delegate_task', 'ghost']);
  });

  it('frontend-only：工具面 = 纯本地工具 ∪ 解析成功的 frontendTools；directTools 只含非标准名字', () => {
    const profile: EvalProfile = { name: 'p', mode: 'frontend-only', frontendTools: ['web_search', 'read_web'] };
    const enabled = [...standard.map(tool), tool('read_web'), tool('live_echo')];
    const surface = resolveProfileSurface({ profile, enabled, standardNames, resolvedFrontendTools: new Set(['web_search', 'read_web']) });
    // 顺序沿用候选顺序（标准面在前、追加的 brain 定义在后）；纯本地三件齐全
    expect(surface.toolDefinitions.map((item) => item.function.name)).toEqual(['calculate', 'show_card', 'web_search', 'get_current_time', 'read_web']);
    for (const name of PURE_LOCAL_FOREGROUND_TOOLS) expect(surface.toolDefinitions.some((item) => item.function.name === name)).toBe(true);
    expect(surface.directTools).toEqual(['read_web']);
  });

  it('frontend-only 与逐工具开关取交集：开关关掉的本地工具不因档位复活', () => {
    const profile: EvalProfile = { name: 'p', mode: 'frontend-only', frontendTools: [] };
    const enabled = [tool('calculate'), tool('delegate_task')];
    const surface = resolveProfileSurface({ profile, enabled, standardNames, resolvedFrontendTools: new Set() });
    expect(surface.toolDefinitions.map((item) => item.function.name)).toEqual(['calculate']);
  });

  it('duplex-only：空工具面、无直调；full：候选全量，directTools 仍按 frontendTools 算', () => {
    const enabled = [...standard.map(tool), tool('read_web')];
    expect(resolveProfileSurface({ profile: { name: 'd', mode: 'duplex-only', frontendTools: ['read_web'] }, enabled, standardNames, resolvedFrontendTools: new Set(['read_web']) }))
      .toEqual({ toolDefinitions: [], directTools: [] });
    const full = resolveProfileSurface({ profile: { name: 'f', mode: 'full', frontendTools: ['read_web', 'web_search'] }, enabled, standardNames, resolvedFrontendTools: new Set(['read_web', 'web_search']) });
    expect(full.toolDefinitions).toHaveLength(enabled.length);
    expect(full.directTools).toEqual(['read_web']);
  });

  it('parseDirectToolArgs / directToolBackfillText / 硬拒字面量', () => {
    expect(parseDirectToolArgs('')).toEqual({});
    expect(parseDirectToolArgs('{bad')).toEqual({});
    expect(parseDirectToolArgs('{"a":1}')).toEqual({ a: 1 });
    expect(directToolBackfillText({ spoken: '结论' }, false)).toBe('结论');
    expect(directToolBackfillText({ spoken: '  ', artifactRef: 'art_1' }, false)).toBe(JSON.stringify({ status: 'ok', artifact_ref: 'art_1' }));
    expect(directToolBackfillText({ spoken: '前半', fullText: '前半后半很长', contentBlockId: 'blk' }, true)).toBe(`前半${DIRECT_TOOL_SHOWN_NOTE}`);
    expect(directToolBackfillText({ spoken: '前半', fullText: '前半后半很长' }, false)).toBe('前半');
    expect(JSON.parse(BACKEND_DISABLED_BACKFILL)).toEqual({ status: 'unavailable', reason: 'backend_disabled' });
  });
});
