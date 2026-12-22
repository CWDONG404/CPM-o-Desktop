/**
 * 左栏一级 = 工作区（store/coding.ts groupByWorkspace）：
 * 每个登记的工作区一组（空的也列，排最后）；临时目录 / 已删工作区的会话各成一组；
 * 组内 需要你 → 进行中 → 其余按更新时间倒序，已关闭的单放；组序按最近动静。
 */
import { describe, expect, it } from 'vitest';
import type { CodingSession, CodingWorkspace } from '@cpmo/protocol';
import { groupByWorkspace, SCRATCH_GROUP } from '../src/store/coding';

const ws = (id: string, name: string): CodingWorkspace => ({ id, name, aliases: [], path: `/repo/${name}`, kind: 'git', isolation: 'direct', createdAt: 0, updatedAt: 0 });

const session = (id: string, patch: Partial<CodingSession>): CodingSession => ({
  id,
  profile: 'claude',
  profileLabel: 'Claude Code',
  agents: ['claude'],
  agentSessionList: [],
  cwd: '/repo',
  isolation: 'direct',
  title: id,
  status: 'idle',
  turnCount: 1,
  createdAt: 0,
  updatedAt: 0,
  ...patch,
});

describe('groupByWorkspace', () => {
  const workspaces = [ws('w1', 'harness'), ws('w2', 'orca'), ws('w3', 'zeta'), ws('w4', 'alpha')];

  it('工作区为一级：空工作区也列（排最后、按名字），临时目录与已删工作区各成一组', () => {
    const groups = groupByWorkspace(
      [
        session('a', { workspaceId: 'w1', updatedAt: 100 }),
        session('b', { workspaceId: 'w2', updatedAt: 300 }),
        session('c', { isolation: 'scratch', updatedAt: 200 }),
        session('d', { workspaceId: 'w9', workspaceName: '旧仓库', updatedAt: 50 }),
      ],
      workspaces,
      'w1',
      '临时目录',
    );
    expect(groups.map((g) => g.key)).toEqual(['w2', SCRATCH_GROUP, 'w1', 'gone:w9', 'w4', 'w3']);
    expect(groups.find((g) => g.key === SCRATCH_GROUP)?.name).toBe('临时目录');
    expect(groups.find((g) => g.key === 'gone:w9')?.name).toBe('旧仓库');
    expect(groups.filter((g) => g.current).map((g) => g.key)).toEqual(['w1']);
  });

  it('组内：需要你 → 进行中 → 其余按更新时间倒序；已关闭的单放、不计在等你的数', () => {
    const [group] = groupByWorkspace(
      [
        session('old', { workspaceId: 'w1', updatedAt: 10 }),
        session('new', { workspaceId: 'w1', updatedAt: 90 }),
        session('busy', { workspaceId: 'w1', status: 'working', updatedAt: 20 }),
        session('ask', { workspaceId: 'w1', status: 'needs_you', updatedAt: 5 }),
        session('gone', { workspaceId: 'w1', status: 'closed', updatedAt: 99 }),
      ],
      [ws('w1', 'harness')],
      undefined,
      '临时目录',
    );
    expect(group?.sessions.map((s) => s.id)).toEqual(['ask', 'busy', 'new', 'old']);
    expect(group?.closed.map((s) => s.id)).toEqual(['gone']);
    expect(group?.needsYou).toBe(1);
    expect(group?.working).toBe(1);
  });
});

describe('会话的上次通话：录音段 → 转写气泡', () => {
  it('按时间排、去掉没出字的段、同角色相邻段合并', async () => {
    const { utterancesToTranscript } = await import('../src/components/coding/codingText');
    const lines = utterancesToTranscript([
      { role: 'assistant', text: '好的，', startedAt: 30 },
      { role: 'user', text: '帮我看看这个项目', startedAt: 10 },
      { role: 'user', text: '', startedAt: 20 },
      { role: 'assistant', text: '我交给 Codex。', startedAt: 40 },
    ]);
    expect(lines.map((line) => [line.role, line.text, line.ts])).toEqual([
      ['user', '帮我看看这个项目', 10],
      ['assistant', '好的，我交给 Codex。', 30],
    ]);
  });
});
