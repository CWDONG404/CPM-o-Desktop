/**
 * 授权卡 / 提问卡的展示拆解（components/prompts/promptView.ts）：
 * run_agent:<档位>:<工具> 拆出 agent 与动作类别，参数摘要去掉「键=」，命令走等宽块；其它工具保持原文。
 */
import { describe, expect, it } from 'vitest';
import type { UserPrompt } from '@cpmo/protocol';
import { authorizeView, questionView } from '../src/components/prompts/promptView';

type Authorize = Extract<UserPrompt, { kind: 'authorize' }>;
const auth = (toolName: string, summary?: string): Authorize =>
  ({
    kind: 'authorize',
    id: 'p1',
    taskId: 't1',
    toolName,
    action: summary !== undefined ? `执行 ${toolName}：${summary}` : `执行 ${toolName}`,
    reason: '【子 Agent Claude Code】需要你批准：执行命令',
    createdAt: 0,
    expiresAt: 60_000,
  }) as Authorize;

describe('authorizeView', () => {
  it('子智能体的命令：拆出档位，去掉 command=，按命令显示', () => {
    expect(authorizeView(auth('run_agent:claude:Bash', 'command=rm -rf build && pnpm i'))).toEqual({
      profile: 'claude',
      tool: 'Bash',
      kind: 'exec',
      body: 'rm -rf build && pnpm i',
      isCommand: true,
    });
  });

  it('改文件 / 读文件 / 联网归到对应类别，路径不当命令', () => {
    expect(authorizeView(auth('run_agent:codex:Edit', 'file_path=/repo/a.ts'))).toMatchObject({ profile: 'codex', kind: 'write', body: '/repo/a.ts', isCommand: false });
    expect(authorizeView(auth('run_agent:claude:Read', 'file_path=/etc/hosts'))).toMatchObject({ kind: 'read', body: '/etc/hosts' });
    expect(authorizeView(auth('run_agent:claude:WebFetch', 'url=https://example.com'))).toMatchObject({ kind: 'network', body: 'https://example.com' });
  });

  it('多键摘要不拆；没有参数时正文为空；认不出的工具归「其它」', () => {
    expect(authorizeView(auth('run_agent:claude:Edit', 'file_path=/a.ts，old_string=x')).body).toBe('file_path=/a.ts，old_string=x');
    expect(authorizeView(auth('run_agent:dsh:mcp__foo'))).toMatchObject({ profile: 'dsh', kind: 'other', body: '' });
  });

  it('不是子智能体的工具：没有 agent，正文保持原文', () => {
    const prompt = { ...auth('fs_delete'), action: '删除 /tmp/x' } as Authorize;
    expect(authorizeView(prompt)).toMatchObject({ kind: 'other', body: '删除 /tmp/x', isCommand: false });
    expect(authorizeView(prompt).profile).toBeUndefined();
  });
});

describe('questionView', () => {
  it('去掉「【子 Agent xxx】」前缀并认出档位', () => {
    expect(questionView('【子 Agent codex】要不要顺便改测试？')).toEqual({ profile: 'codex', text: '要不要顺便改测试？' });
    expect(questionView('选哪个？')).toEqual({ text: '选哪个？' });
  });
});
