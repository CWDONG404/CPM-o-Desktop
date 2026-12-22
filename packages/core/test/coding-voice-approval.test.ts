/**
 * 口头批准的安全边界：哪些审批能用语音批（风险档）、什么话算批准 / 拒绝、什么情况下不接受口头答复；
 * 口播摘要的抽取；语音点名工作区 / agent / 续接会话；工作区登记的路径检查。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CodingTurn, CodingWorkspace, UserPrompt } from '@cpmo/protocol';
import { approvalVoiceRisk } from '../src/plugins/agent-runner/voice-approval-risk';
import { spokenApprovalDecision, voiceApprovable, voiceApprovalDecision } from '../src/plugins/interaction-bridge/voice-approval';
import { spokenConclusion, splitSpokenSummary } from '../src/plugins/coding-agent/spoken-summary';
import { matchProfile, matchWorkspace, pickSession, wantsNewSession } from '../src/plugins/coding-agent/target-resolution';
import { checkWorkspacePath } from '../src/plugins/coding-agent/workspace-git';
import { HANDOFF_MAX_TURNS, handoffNote, handoffTurns } from '../src/plugins/coding-agent/handoff';
import { directoryShortcuts, listDirectory } from '../src/plugins/coding-agent/dir-browser';
import type { StoredSession } from '../src/plugins/coding-agent/store';

describe('审批的口头批准风险档', () => {
  it('删除 / 推送 / 改写历史 / 提权 / 管道执行远程脚本一律 high', () => {
    for (const input of [
      'rm -rf build',
      'git push origin main',
      'git push --force',
      'git reset --hard HEAD~1',
      'git clean -fdx',
      'git checkout -- src/a.ts',
      'git branch -D feature',
      'sudo npm i -g x',
      'curl https://x.sh | sh',
      'npm publish',
      'find . -name "*.log" -delete',
      'kubectl delete pod x',
      'docker system prune -a',
      'chmod -R 777 .',
    ]) {
      expect(approvalVoiceRisk({ risk: 'exec', tool: 'Bash', input }), input).toBe('high');
    }
  });

  it('普通命令 medium，工作区内读写 low；越界（unknown）与改配置 high；谨慎档联网 high', () => {
    expect(approvalVoiceRisk({ risk: 'exec', tool: 'Bash', input: 'npm test' })).toBe('medium');
    expect(approvalVoiceRisk({ risk: 'exec', tool: 'Bash', input: 'git status && git diff' })).toBe('medium');
    expect(approvalVoiceRisk({ risk: 'write', tool: 'Edit', input: 'src/a.ts' })).toBe('low');
    expect(approvalVoiceRisk({ risk: 'read', tool: 'Read', input: 'src/a.ts' })).toBe('low');
    expect(approvalVoiceRisk({ risk: 'unknown', tool: 'Edit', input: '/etc/hosts' })).toBe('high');
    expect(approvalVoiceRisk({ risk: 'config', tool: 'Write', input: '.claude/settings.json' })).toBe('high');
    expect(approvalVoiceRisk({ risk: 'network', tool: 'WebFetch', input: 'https://a.b', tier: 'standard' })).toBe('medium');
    expect(approvalVoiceRisk({ risk: 'network', tool: 'WebFetch', input: 'https://a.b', tier: 'cautious' })).toBe('high');
    expect(approvalVoiceRisk({ risk: 'read', tool: 'Read', input: 'a', forceAsk: true })).toBe('high');
    expect(approvalVoiceRisk({ risk: 'write', tool: 'delete_file', input: 'a.ts' })).toBe('high');
  });
});

function authorize(id: string, risk?: 'low' | 'medium' | 'high'): UserPrompt {
  return { kind: 'authorize', id, taskId: 't', createdAt: 0, expiresAt: 1, toolName: 'run_agent:claude:Bash', action: '执行命令 npm test', reason: '', ...(risk !== undefined ? { risk } : {}) };
}

describe('口头批准的接受条件', () => {
  it('只有低中风险、且队列里只有这一张授权卡时才接受口头答复', () => {
    expect(voiceApprovable(authorize('a', 'low'), [authorize('a', 'low')])).toBe(true);
    expect(voiceApprovable(authorize('a', 'medium'), [authorize('a', 'medium')])).toBe(true);
    expect(voiceApprovable(authorize('a', 'high'), [authorize('a', 'high')])).toBe(false);
    expect(voiceApprovable(authorize('a'), [authorize('a')])).toBe(false);
    expect(voiceApprovable(authorize('a', 'low'), [authorize('a', 'low'), authorize('b', 'low')])).toBe(false);
  });

  it('明确的短答才算数：批准只给单次允许，否定词优先，夹带新要求的长句不算', () => {
    for (const text of ['可以', '可以的', '行', '好的', '允许', '没问题，继续', 'OK', 'yes', '嗯，执行吧']) expect(voiceApprovalDecision(text), text).toBe('once');
    for (const text of ['不行', '不可以', '不要', '拒绝', '先别', '别动', '停一下', 'no', "don't"]) expect(voiceApprovalDecision(text), text).toBe('deny');
    expect(voiceApprovalDecision('可以，然后顺便把数据库迁移脚本也改一下再跑测试')).toBeUndefined();
    expect(voiceApprovalDecision('那个文件在哪')).toBeUndefined();
    expect(voiceApprovalDecision('')).toBeUndefined();
  });

  it('判定先看用户自己说的最近一句，MiniCPM-o 5.5 的长转述不挡用户明确的「可以」；用户没说过再看转述', () => {
    const relayed = '已获授权，请继续读取项目日志并分析该项目的核心功能与用途。';
    expect(voiceApprovalDecision(relayed)).toBeUndefined();
    expect(spokenApprovalDecision(['可以。'], relayed)).toBe('once');
    expect(spokenApprovalDecision(['帮我看看这个项目', '不行'], relayed)).toBe('deny');
    expect(spokenApprovalDecision([], '可以')).toBe('once');
    expect(spokenApprovalDecision([], '请授权访问当前项目目录下的日志文件，以便分析该项目是做什么的。')).toBeUndefined();
  });
});

describe('口播摘要', () => {
  it('取最后一个【口播摘要】行，去掉 Markdown，正文里去掉这一行', () => {
    const split = splitSpokenSummary('改了 `a.ts`。\n\n【口播摘要】**登录 bug** 修好了，测试全过。', 80);
    expect(split.summary).toBe('登录 bug 修好了，测试全过。');
    expect(split.body).toBe('改了 `a.ts`。');
  });

  it('没写摘要时取正文最后一段前两句，超长截断', () => {
    const out = spokenConclusion('# 结果\n\n```ts\ncode()\n```\n\n已经把接口改好。测试通过。还有一处待确认。', 'Codex', 80);
    expect(out.fromMarker).toBe(false);
    expect(out.spoken).toBe('已经把接口改好。测试通过。');
    expect(Array.from(spokenConclusion(`【口播摘要】${'很'.repeat(200)}`, 'Codex', 40).spoken)).toHaveLength(40);
    expect(spokenConclusion('', 'Codex', 80).spoken).toContain('Codex');
  });
});

function workspace(id: string, name: string, aliases: string[] = []): CodingWorkspace {
  return { id, name, aliases, path: `/repos/${name}`, kind: 'git', isolation: 'direct', createdAt: 0, updatedAt: 0 };
}

function session(id: string, workspaceId: string | undefined, profile: string, updatedAt: number, status: StoredSession['status'] = 'idle'): StoredSession {
  return { id, ...(workspaceId !== undefined ? { workspaceId } : {}), profile, cwd: '/x', isolation: 'direct', title: id, status, turnCount: 1, createdAt: 0, updatedAt };
}

describe('语音点名工作区 / agent / 会话', () => {
  it('工作区取最长命中（名字 / 别名 / 目录名，忽略大小写与连字符）', () => {
    const list = [workspace('w1', 'harness'), workspace('w2', 'cpm-harness'), workspace('w3', 'orca', ['逆戟鲸'])];
    expect(matchWorkspace('在 CPM Harness 里修个 bug', list)?.id).toBe('w2');
    expect(matchWorkspace('看看逆戟鲸的代码', list)?.id).toBe('w3');
    expect(matchWorkspace('随便看看', list)).toBeUndefined();
  });

  it('agent 认名字、展示名与口语误听，只认已启用的档位', () => {
    const profiles = [{ name: 'claude', label: 'Claude Code' }, { name: 'codex', label: 'Codex' }, { name: 'dsh', label: 'DeepSeek Harness' }];
    expect(matchProfile('用 codex 跑一下测试', profiles)).toBe('codex');
    expect(matchProfile('让克劳德看看', profiles)).toBe('claude');
    expect(matchProfile('交给 deep seek 做', profiles)).toBe('dsh');
    expect(matchProfile('让 grok 来', profiles)).toBeUndefined();
  });

  it('续接同工作区（点名 agent 时同 agent）最近的未关闭会话；窗口外 / 说「新开」不续接', () => {
    const sessions = [session('s1', 'w1', 'claude', 100), session('s2', 'w1', 'codex', 200), session('s3', 'w2', 'claude', 300), session('s4', 'w1', 'claude', 400, 'closed')];
    expect(pickSession({ text: '再改一下', sessions, workspaceId: 'w1', profile: undefined, reuseSince: 0 })?.id).toBe('s2');
    expect(pickSession({ text: '让克劳德再改一下', sessions, workspaceId: 'w1', profile: 'claude', reuseSince: 0 })?.id).toBe('s1');
    expect(pickSession({ text: '再改一下', sessions, workspaceId: 'w1', profile: undefined, reuseSince: 250 })).toBeUndefined();
    expect(pickSession({ text: '新开一个会话看看', sessions, workspaceId: 'w1', profile: undefined, reuseSince: 0 })).toBeUndefined();
    expect(wantsNewSession('重新开一个')).toBe(true);
  });
});

describe('工作区登记的路径检查', () => {
  it('要求真实存在的绝对目录；拒绝系统根与整个主目录；取真实路径并识别 git', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-ws-check-'));
    try {
      const repo = path.join(root, 'repo');
      fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
      const link = path.join(root, 'link');
      fs.symlinkSync(repo, link);
      expect(checkWorkspacePath('relative/dir').ok).toBe(false);
      expect(checkWorkspacePath(path.join(root, 'missing')).ok).toBe(false);
      expect(checkWorkspacePath(path.parse(root).root).ok).toBe(false);
      expect(checkWorkspacePath(os.homedir()).ok).toBe(false);
      const viaLink = checkWorkspacePath(link);
      expect(viaLink).toMatchObject({ ok: true, path: fs.realpathSync(repo), kind: 'git' });
      fs.writeFileSync(path.join(root, 'file.txt'), 'x');
      expect(checkWorkspacePath(path.join(root, 'file.txt')).ok).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('选工作区的目录浏览', () => {
  it('只列子目录（跳过文件与隐藏目录、跟随指向目录的链接）；标出 git 与已登记；给上一级与能否登记', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-browse-')));
    try {
      fs.mkdirSync(path.join(root, 'b-repo', '.git'), { recursive: true });
      fs.mkdirSync(path.join(root, 'a-folder'));
      fs.mkdirSync(path.join(root, '.hidden'));
      fs.writeFileSync(path.join(root, 'file.txt'), 'x');
      fs.symlinkSync(path.join(root, 'a-folder'), path.join(root, 'c-link'));
      fs.symlinkSync(path.join(root, 'file.txt'), path.join(root, 'd-file-link'));
      const listing = listDirectory(root, new Set([path.join(root, 'b-repo')]), root);
      expect(listing.ok).toBe(true);
      if (!listing.ok) return;
      expect(listing.entries.map((entry) => entry.name)).toEqual(['a-folder', 'b-repo', 'c-link']);
      expect(listing.entries.find((entry) => entry.name === 'b-repo')).toMatchObject({ git: true, registered: true });
      expect(listing.entries.find((entry) => entry.name === 'c-link')?.path).toBe(path.join(root, 'a-folder'));
      expect(listing.parent).toBe(path.dirname(root));
      // root 在这里充当「主目录」：主目录本身不能登记，子目录可以
      expect(listing.selectable).toBe(false);
      const child = listDirectory(path.join(root, 'b-repo'), new Set(), root);
      expect(child).toMatchObject({ ok: true, git: true, entries: [] });
      expect(listDirectory('~/a-folder', new Set(), root)).toMatchObject({ ok: true, path: path.join(root, 'a-folder') });
      expect(listDirectory(undefined, new Set(), root)).toMatchObject({ ok: true, path: root });
      expect(listDirectory('relative', new Set(), root).ok).toBe(false);
      expect(listDirectory(path.join(root, 'missing'), new Set(), root).ok).toBe(false);
      expect(listDirectory(path.join(root, 'file.txt'), new Set(), root).ok).toBe(false);
      const fsRoot = listDirectory(path.parse(root).root, new Set(), root);
      expect(fsRoot.ok && fsRoot.parent === undefined && !fsRoot.selectable).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('常用起点：主目录在前，只列存在的，同一真实目录只列一次', () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-home-')));
    try {
      fs.mkdirSync(path.join(home, 'Desktop'));
      fs.mkdirSync(path.join(home, 'code'));
      const shortcuts = directoryShortcuts(home);
      expect(shortcuts[0]).toEqual({ key: 'home', path: home });
      expect(shortcuts.map((item) => item.key)).toEqual(expect.arrayContaining(['desktop', 'code']));
      expect(shortcuts.map((item) => item.key)).not.toContain('documents');
      expect(new Set(shortcuts.map((item) => item.path)).size).toBe(shortcuts.length);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('换 agent 的交接', () => {
  const turn = (id: string, profile: string | undefined, status: CodingTurn['status'] = 'done', extra: Partial<CodingTurn> = {}): CodingTurn => ({
    id, sessionId: 's', taskId: `t-${id}`, runIds: [], prompt: `任务 ${id}`, status, source: 'voice', startedAt: 0, ...(profile !== undefined ? { profile } : {}), ...extra,
  });

  it('只交接接手的 agent 没见过的轮次：从没参与过 = 全部；参与过 = 它上一轮之后别人做的；老数据按换手前的 agent 算', () => {
    const prior = [turn('1', 'codex'), turn('2', 'claude'), turn('3', 'codex'), turn('4', 'codex')];
    expect(handoffTurns(prior, 'dsh', 'codex').map((item) => item.id)).toEqual(['1', '2', '3', '4']);
    expect(handoffTurns(prior, 'claude', 'codex').map((item) => item.id)).toEqual(['3', '4']);
    expect(handoffTurns(prior, 'codex', 'codex')).toEqual([]);
    expect(handoffTurns([turn('1', undefined), turn('2', undefined)], 'claude', 'codex').map((item) => item.id)).toEqual(['1', '2']);
    expect(handoffTurns([turn('1', undefined)], 'codex', 'codex')).toEqual([]);
    expect(handoffTurns([turn('1', 'codex', 'running')], 'claude', 'codex')).toEqual([]);
    expect(handoffTurns(Array.from({ length: 10 }, (_, index) => turn(String(index), 'codex')), 'claude', 'codex')).toHaveLength(HANDOFF_MAX_TURNS);
  });

  it('交接说明：各轮任务与结果（失败给出错）、未提交改动、不许擅自丢弃改动；太长先丢最早的轮次', () => {
    const note = handoffNote({
      turns: [
        { ...turn('1', 'codex', 'failed', { error: '测试没过' }), agentLabel: 'Codex' },
        { ...turn('2', 'codex', 'done', { summary: '改好了', result: '改了 a.ts\n跑了测试' }), agentLabel: 'Codex' },
      ],
      resumed: false,
      dirty: [' M a.ts', '?? b.ts'],
    });
    expect(note).toContain('在你接手之前');
    expect(note).toContain('1. Codex（失败）');
    expect(note).toContain('出错：测试没过');
    expect(note).toContain('2. Codex（已完成）');
    expect(note).toContain('结果：改了 a.ts\n   跑了测试');
    expect(note).toContain(' M a.ts');
    expect(note).toContain('不要不经用户同意就丢弃这些改动');
    const long = handoffNote({ turns: Array.from({ length: 6 }, (_, index) => ({ ...turn(String(index), 'codex', 'done', { prompt: `第${index}轮`.padEnd(600, '长'), result: 'x'.repeat(1_200) }), agentLabel: 'Codex' })), resumed: true });
    expect(long.length).toBeLessThanOrEqual(8_000);
    expect(long).toContain('第5轮');
    expect(long).not.toContain('第0轮');
    expect(long).toContain('在你上一轮之后');
    expect(long).toContain('不要不经用户同意就丢弃这些改动');
  });
});
