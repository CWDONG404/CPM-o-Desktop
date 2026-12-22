/**
 * 「让后台做完」的提醒行视图（components/session/BackgroundRecapLine.tsx）：
 * - 一句话 = lead + list（做完 / 没做成计数 + 摘要 + 「等 N 个」），「去看看」与 × 的可访问名走文案包；
 * - 有没做成的任务时圆点用告警色；
 * - 六语都能拼出一句（三种开头互不相同、摘要都在句中）；
 * - 「去看看」点击 / 回车、× 点击各自回调（本仓库前端测试无 DOM：展开元素树直接调 onClick / onKeyDown）。
 */
import React, { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Button } from 'antd';
import { describe, expect, it, vi } from 'vitest';
import { BackgroundRecapLine } from '../src/components/session/BackgroundRecapLine';
import type { BackgroundRecap } from '../src/store/backgroundRecap';
import type { TaskSummary } from '../src/types/api';
import { getMessages } from '../src/i18n/messages';
import { LOCALES } from '../src/i18n/locale';
import { STATUS_CRITICAL_FILL, STATUS_OK_FILL } from '../src/theme/tokens';

const zh = getMessages('zh-CN').start.backgroundRecap;

const task = (id: string, status: 'done' | 'failed', request = id): TaskSummary => ({
  id, request, mode: 'default', status, rounds: 1, createdAt: 1, updatedAt: 2, sessionId: 's1', pendingSends: 0, openPipes: 0,
});
const recapOf = (done: string[], failed: string[] = []): BackgroundRecap => ({
  done: done.map((id) => task(id, 'done')),
  failed: failed.map((id) => task(id, 'failed')),
  latestAt: 2,
});
const noop = (): void => undefined;
const render = (recap: BackgroundRecap, words = zh, variant: 'start' | 'bar' = 'start'): string =>
  renderToStaticMarkup(<BackgroundRecapLine recap={recap} words={words} variant={variant} onView={noop} onDismiss={noop} />);

/** 元素树里按谓词找（只展开宿主元素的 children，不渲染组件内部）。 */
function find(node: ReactNode, predicate: (element: ReactElement) => boolean): ReactElement | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, predicate);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }
  if (!isValidElement(node)) return undefined;
  if (predicate(node)) return node;
  return find((node.props as { children?: ReactNode }).children, predicate);
}

describe('BackgroundRecapLine', () => {
  it('一句话：做完 / 没做成计数 + 摘要 + 等 N 个；「去看看」与 × 的可访问名', () => {
    const html = render(recapOf(['订会议室', '查航班', '整理纪要', '发邮件'], ['退订会员']));
    expect(html).toContain('role="status"');
    expect(html).toContain('上次会话结束后，后台做完了 4 个任务，1 个没做成：订会议室；查航班；整理纪要 等 2 个。');
    expect(html).toContain(`>${zh.view}</a>`);
    expect(html).toContain(`aria-label="${zh.dismiss}"`);
    expect(html).toContain(`title="${zh.dismiss}"`);
  });

  it('只有做完 / 只有没做成：各自一种开头，不出「等 N 个」', () => {
    expect(render(recapOf(['订会议室']))).toContain('上次会话结束后，后台做完了 1 个任务：订会议室。');
    expect(render(recapOf([], ['退订会员', '查快递']))).toContain('上次会话结束后，后台有 2 个任务没做成：退订会员；查快递。');
  });

  it('有没做成的任务时圆点用告警色，否则用正常色', () => {
    expect(render(recapOf(['a'], ['b']))).toContain(`background:${STATUS_CRITICAL_FILL}`);
    expect(render(recapOf(['a']))).toContain(`background:${STATUS_OK_FILL}`);
  });

  it('还没有结束过的会话（只有定时任务做完）：不说「上次会话结束后」；缺省照旧带', () => {
    expect(render({ ...recapOf(['a']), afterSession: false })).not.toContain('上次会话结束后');
    expect(render({ ...recapOf(['a']), afterSession: false })).toContain('后台做完了 1 个任务');
    expect(render(recapOf(['a']))).toContain('上次会话结束后，后台做完了 1 个任务');
  });

  it('两种版式：开始页浅强调底；对话页通栏描边', () => {
    expect(render(recapOf(['a']), zh, 'start')).toContain('max-width:640px');
    expect(render(recapOf(['a']), zh, 'bar')).toContain('border:1px solid');
  });

  it('六语：三种开头互不相同、摘要都进句子、按钮有字', () => {
    for (const locale of LOCALES) {
      const words = getMessages(locale).start.backgroundRecap;
      const leads = [words.lead(2, 0), words.lead(0, 2), words.lead(2, 1)];
      expect(new Set(leads).size, locale).toBe(3);
      for (const lead of leads) expect(lead.trim(), locale).not.toBe('');
      // 还没有结束过的会话（只有定时任务做完）：另一套开头——不提「上次会话」，三种同样互不相同、都比带前缀的短
      const fresh = [words.lead(2, 0, false), words.lead(0, 2, false), words.lead(2, 1, false)];
      expect(new Set(fresh).size, locale).toBe(3);
      fresh.forEach((lead, index) => {
        expect(lead.trim(), locale).not.toBe('');
        expect(lead, locale).not.toBe(leads[index]);
        expect(lead.length, locale).toBeLessThan(leads[index]!.length);
      });
      const list = words.list(['Alpha', 'Beta'], 3);
      expect(list, locale).toContain('Alpha');
      expect(list, locale).toContain('Beta');
      expect(list, locale).toContain('3');
      expect(words.list(['Alpha'], 0), locale).not.toContain('0');
      const html = render(recapOf(['Alpha']), words);
      expect(html, locale).toContain('Alpha');
      expect(html, locale).toContain(words.view);
      expect(words.dismiss.trim(), locale).not.toBe('');
    }
  });

  it('「去看看」点击 / 回车 / 空格、× 点击各自回调', () => {
    const onView = vi.fn();
    const onDismiss = vi.fn();
    const tree = BackgroundRecapLine({ recap: recapOf(['a']), words: zh, variant: 'bar', onView, onDismiss });
    const view = find(tree, (element) => element.type === 'a');
    const dismiss = find(tree, (element) => element.type === Button);
    const viewProps = view?.props as { onClick(): void; onKeyDown(event: { key: string }): void };
    viewProps.onClick();
    viewProps.onKeyDown({ key: 'Enter' });
    viewProps.onKeyDown({ key: ' ' });
    viewProps.onKeyDown({ key: 'Tab' });
    expect(onView).toHaveBeenCalledTimes(3);
    (dismiss?.props as { onClick(): void }).onClick();
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
