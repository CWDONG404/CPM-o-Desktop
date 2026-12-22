/**
 * 授权卡的突出提示（子智能体审批的「越出工作区：…」等）：整行渲染在参数摘要之前、醒目样式，不截断；
 * 没有提示的卡片不多出这一行；队首预告也带上它。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

// 组件依赖链上的 store 载入时会碰 window（dev 调试口）：载入前摆一个最小的 window（vi.hoisted 先于 import 执行）
vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    setTimeout: (): number => 0,
    clearTimeout: noop,
    location: { protocol: 'http:', host: 'test.local', search: '' },
  };
});

import { PromptCard } from '../src/components/prompts/PromptCard';
import { promptPreview, type UserPrompt } from '../src/store/prompts';

const NOTE = `越出工作区：/Users/someone/projects/${'很长的目录名'.repeat(30)}/deploy.sh`;

function authorize(notice?: string): UserPrompt {
  return {
    kind: 'authorize',
    id: 'prompt_1',
    taskId: 'task_1',
    sessionId: 'sess_1',
    createdAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    toolName: 'run_agent:claude:Bash',
    action: '执行 run_agent:claude:Bash：command=bash deploy.sh',
    ...(notice !== undefined ? { notice } : {}),
    reason: '标准档：高风险工具先问你',
  };
}

describe('授权卡突出提示', () => {
  it('notice 整行渲染在参数摘要之前（醒目样式、role=alert），不截断', () => {
    const html = renderToStaticMarkup(<PromptCard prompt={authorize(NOTE)} index={1} total={1} />);
    expect(html).toContain('cpm-prompt-notice');
    expect(html).toContain('role="alert"');
    expect(html).toContain(NOTE);
    expect(html.indexOf(NOTE)).toBeLessThan(html.indexOf('执行 run_agent:claude:Bash'));
  });

  it('没有提示的卡片不多出提示行；队首预告带上提示', () => {
    expect(renderToStaticMarkup(<PromptCard prompt={authorize()} index={1} total={1} />)).not.toContain('cpm-prompt-notice');
    expect(promptPreview(authorize(NOTE))).toBe(`授权「${NOTE}；执行 run_agent:claude:Bash：command=bash deploy.sh」`);
    expect(promptPreview(authorize())).toBe('授权「执行 run_agent:claude:Bash：command=bash deploy.sh」');
  });
});
