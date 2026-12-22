/**
 * 能不能开始（hooks/useReadiness.deriveReadiness）：只看语音模型（体检 o5-adapter 不是 fail）与有没有启用的 coding agent；
 * 任务模型（brain）/ executor 体检项不参与（本界面的委派一律交给 coding agent）。
 */
import { describe, expect, it } from 'vitest';
import type { CodingFrontState } from '@cpmo/protocol';
import { deriveReadiness } from '../src/hooks/useReadiness';
import type { HealthPrecheckItem } from '../src/types/api';

const TITLES = { voice: '语音模型', agent: 'coding agent' };
const item = (key: string, status: HealthPrecheckItem['status'], href?: string): HealthPrecheckItem =>
  ({ key, label: key, status, detail: '', ...(href !== undefined ? { action: { label: '去设置', href } } : {}) }) as HealthPrecheckItem;
const front = (profiles: number): CodingFrontState =>
  ({ workspaces: [], profiles: Array.from({ length: profiles }, (_, i) => ({ name: `p${i}`, label: `P${i}`, isDefault: i === 0 })) }) as unknown as CodingFrontState;

describe('deriveReadiness', () => {
  it('都到了且都好：可以开始（brain / executor 失败不拦）', () => {
    const got = deriveReadiness([item('o5-adapter', 'ok'), item('brain', 'fail'), item('executor', 'fail')], front(1), TITLES);
    expect(got).toEqual({ loaded: true, blocking: [] });
  });

  it('语音模型 fail：拦，指到体检给的设置位置；没有启用的 agent：拦', () => {
    const got = deriveReadiness([item('o5-adapter', 'fail', '/settings?ns=o5-adapter')], front(0), TITLES);
    expect(got.blocking.map((row) => [row.key, row.href])).toEqual([
      ['voice', '/settings?ns=o5-adapter'],
      ['agent', '/capabilities?tab=agents'],
    ]);
  });

  it('还没到：loaded=false，不拦', () => {
    expect(deriveReadiness(undefined, null, TITLES)).toEqual({ loaded: false, blocking: [] });
  });
});
