/**
 * coding 前台的 O5 提示词（coding-agent/foreground-prompt.ts）：delegate_task 描述换 coding 口径、现状快照块、授权卡转述成人话。
 */
import { describe, expect, it } from 'vitest';
import type { ToolDefinition } from '@cpmo/protocol';
import { CODING_FOREGROUND_PROMPT, CODING_FOREGROUND_PROMPT_EN, codingContextBlock, codingPromptWithTools, codingDelegateTool, codingVisionBlock, spokenApprovalAction } from '../src/plugins/coding-agent/foreground-prompt';

const delegate: ToolDefinition = {
  type: 'function',
  function: {
    name: 'delegate_task',
    description: '旧描述',
    parameters: { type: 'object', properties: { message: { type: 'string', description: '旧' } }, required: [], additionalProperties: false },
  },
};

describe('coding 前台提示词', () => {
  it('提示词里用到的回填标记与 CPM-o 实际发给 MiniCPM-o 5.5 的一致', () => {
    for (const marker of ['【后台请求授权】', '【后台提问】', '【后台进度】', '【忽略】', '后台任务已取消。', 'delegate_task']) expect(CODING_FOREGROUND_PROMPT).toContain(marker);
  });

  it('delegate_task：只换描述，参数结构不动；别的工具原样', () => {
    const tool = codingDelegateTool(delegate, 'zh-CN');
    expect(tool.function.description).toMatch(/^把事情交给本机的 coding agent/);
    const parameters = tool.function.parameters as { properties: { message: { type: string; description: string } }; required: string[]; additionalProperties: boolean };
    expect(parameters.properties.message.type).toBe('string');
    expect(parameters.properties.message.description).toContain('不要写「让后台');
    expect(parameters.required).toEqual([]);
    expect(parameters.additionalProperties).toBe(false);
    expect((delegate.function.parameters as { properties: { message: { description: string } } }).properties.message.description).toBe('旧');
    expect(codingDelegateTool(delegate, 'en').function.description).toMatch(/^Hand work to a local coding agent/);
    const other = { ...delegate, function: { ...delegate.function, name: 'web_search' } };
    expect(codingDelegateTool(other, 'zh-CN')).toBe(other);
  });

  it('现状快照：工作区（别名 / 目录不存在）、当前工作区、选中的会话、agent（默认 / 没启用）', () => {
    const block = codingContextBlock(
      {
        workspaces: [{ name: 'cpm-harness', aliases: ['cpm'] }, { name: '3D-Speaker', aliases: [], missing: true }],
        currentWorkspace: 'cpm-harness',
        focused: { title: '查分支', workspace: 'cpm-harness', agent: 'Codex', status: 'idle' },
        agents: [{ label: 'Claude Code', enabled: true, isDefault: true }, { label: 'Codex', enabled: true, isDefault: false }, { label: 'DeepSeek Harness', enabled: false, isDefault: false }],
      },
      'zh-CN',
    );
    expect(block).toBe(
      [
        '[coding 前台现状]（通话开始时的快照，用户可能会在界面上切换）',
        '工作区：cpm-harness（也叫 cpm）、3D-Speaker［目录不存在］',
        '当前工作区：cpm-harness',
        '界面上选中的会话：「查分支」— cpm-harness · Codex · 空闲',
        'coding agent：Claude Code（默认）、Codex；没启用：DeepSeek Harness',
      ].join('\n'),
    );
    expect(codingContextBlock({ workspaces: [], agents: [] }, 'zh-CN')).toContain('工作区：还没有登记');
    expect(codingContextBlock({ workspaces: [], agents: [] }, 'en')).toContain('Workspaces: none registered yet');
  });

  it('授权卡转述：子智能体的工具名换成人话、去掉键名；不是子智能体的返回 undefined', () => {
    const label = (profile: string): string => ({ claude: 'Claude Code', codex: 'Codex' })[profile] ?? profile;
    expect(spokenApprovalAction('run_agent:claude:Bash', '执行 run_agent:claude:Bash：command=git push --force', label)).toBe('Claude Code 想运行命令：git push --force');
    expect(spokenApprovalAction('run_agent:codex:Edit', '执行 run_agent:codex:Edit：file_path=/Users/x/.zshrc', label)).toBe('Codex 想修改文件：/Users/x/.zshrc');
    expect(spokenApprovalAction('run_agent:dsh:mcp_x', '执行 run_agent:dsh:mcp_x', label)).toBe('dsh 想执行 mcp_x');
    expect(spokenApprovalAction('run_agent:claude:Bash', '执行 run_agent:claude:Bash：command=ls', label, 'en')).toBe('Claude Code wants to run a command: ls');
    expect(spokenApprovalAction('fs_delete', '删除 /tmp/x', label)).toBeUndefined();
  });
});

describe('coding 提示词：开放前台工具时的「你能做什么」段', () => {
  it('内置提示词换段（中 / 英），自定义提示词和没有工具时原样', () => {
    const zh = codingPromptWithTools(CODING_FOREGROUND_PROMPT, 'zh-CN', ['web_search', 'calculate']);
    expect(zh).toContain('可以用你自己的工具直接办：web_search、calculate');
    expect(zh).not.toContain('你只有 delegate_task 一个工具');
    expect(zh).toContain('【怎么写 message】');
    const en = codingPromptWithTools(CODING_FOREGROUND_PROMPT_EN, 'en', ['web_search']);
    expect(en).toContain('with your own tools: web_search');
    expect(en).not.toContain('Your only tool is delegate_task');
    expect(codingPromptWithTools(CODING_FOREGROUND_PROMPT, 'zh-CN', [])).toBe(CODING_FOREGROUND_PROMPT);
    expect(codingPromptWithTools('自定义', 'zh-CN', ['web_search'])).toBe('自定义');
  });
});

describe('知识性问答 MiniCPM-o 5.5 自己答（2026-12-08 用户：「对于一些知识性的问答，希望 o5 可以直接回答而不用调用后台」）', () => {
  it('只留委派 / 开放前台工具两种口径、中英文都写明：知识性问题直接口头回答；delegate_task 描述也说不用它', () => {
    const zh = [CODING_FOREGROUND_PROMPT, codingPromptWithTools(CODING_FOREGROUND_PROMPT, 'zh-CN', ['web_search'])];
    for (const prompt of zh) {
      expect(prompt).toContain('知识性的问题直接用口语回答，不调用工具');
      expect(prompt).not.toContain('解释一个通用的编程概念');
    }
    const en = [CODING_FOREGROUND_PROMPT_EN, codingPromptWithTools(CODING_FOREGROUND_PROMPT_EN, 'en', ['web_search'])];
    for (const prompt of en) {
      expect(prompt).toContain('Answer knowledge questions yourself, out loud, without tools');
      expect(prompt).not.toContain('general programming concept');
    }
    expect(codingDelegateTool(delegate, 'zh-CN').function.description).toContain('知识性问题，直接口头回答，不调用它');
    expect(codingDelegateTool(delegate, 'en').function.description).toContain('answered directly by you, without this tool');
  });
});

describe('画面里的东西 MiniCPM-o 5.5 自己看着答（2026-12-08：问画面里的内容对不对，MiniCPM-o 5.5 先拍照再委派）', () => {
  it('看画面一段与拍照说明都写明：问画面内容自己答，拍照只在要 agent 照着画面做事时用', () => {
    expect(codingVisionBlock('zh-CN')).toContain('你自己按看到的回答，不用拍照，也不用交给 coding agent');
    expect(codingVisionBlock('en')).toContain("don't take a photo or delegate for that");
    const zh = codingPromptWithTools(CODING_FOREGROUND_PROMPT, 'zh-CN', ['take_photo']);
    expect(zh).toContain('只在要 coding agent 照着画面做事时拍');
  });
});
