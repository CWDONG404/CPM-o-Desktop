/**
 * 回放页页头「⋯」菜单（components/replay/ReplayHeaderActions.replayMenuItems，01-06）：
 * 静态渲染 antd Menu（与下拉里同一份 items），核对——
 * - 顺序：保留 → 归档 →（推送）→ 删除；保留 / 归档各带一句说明，已保留 / 已归档时换成「取消保留」「取消归档」与对应说明；
 * - 删除是危险项；会话进行中时归档与删除不可用，并说明原因；保留照常可用；
 * - 推送项只在装了推送目标且它说现在能推时出现；提交中的项不可再点。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Menu } from 'antd';
import { describe, expect, it } from 'vitest';
import { replayMenuItems, type ReplayMenuState } from '../src/components/replay/ReplayHeaderActions';
import { getMessages } from '../src/i18n/messages';

import { FAKE_PUSH_WORDS } from './helpers/fakeSessionPush';

const actions = getMessages('zh-CN').replay.actions;

function render(state: Partial<ReplayMenuState> = {}): string {
  const items = replayMenuItems({ pinned: false, archived: false, live: false, pushEnabled: false, ...state }, actions);
  return renderToStaticMarkup(<Menu items={items} />);
}

/** 某一项（按菜单项文字定位）的 <li> 开标签。 */
function itemTag(html: string, text: string): string {
  const at = html.indexOf(`>${text}<`);
  expect(at, text).toBeGreaterThan(-1);
  const start = html.lastIndexOf('<li', at);
  return html.slice(start, html.indexOf('>', start) + 1);
}

describe('回放页「⋯」菜单', () => {
  it('默认：保留 → 归档 → 删除，保留 / 归档各带一句说明，删除是危险项；没有推送目标时不出推送项', () => {
    const html = render();
    const order = [actions.pin, actions.archive, actions.delete].map((text) => html.indexOf(`>${text}<`));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).toContain(actions.pinDesc);
    expect(html).toContain(actions.archiveDesc);
    expect(itemTag(html, actions.delete)).toContain('ant-menu-item-danger');
    expect(itemTag(html, actions.pin)).not.toContain('ant-menu-item-disabled');
    expect(itemTag(html, actions.archive)).not.toContain('ant-menu-item-disabled');
    expect(html).not.toContain(FAKE_PUSH_WORDS.action);
    expect(html).not.toContain(actions.busyHint);
  });

  it('已保留 / 已归档：换成「取消保留」「取消归档」与各自的说明', () => {
    const html = render({ pinned: true, archived: true });
    expect(html).toContain(`>${actions.unpin}<`);
    expect(html).toContain(actions.unpinDesc);
    expect(html).toContain(`>${actions.unarchive}<`);
    expect(html).toContain(actions.unarchiveDesc);
    expect(html).not.toContain(`>${actions.pin}<`);
    expect(html).not.toContain(`>${actions.archive}<`);
  });

  it('会话进行中：归档与删除不可用并说明原因，保留照常可用', () => {
    const html = render({ live: true });
    expect(itemTag(html, actions.archive)).toContain('ant-menu-item-disabled');
    expect(itemTag(html, actions.delete)).toContain('ant-menu-item-disabled');
    expect(itemTag(html, actions.pin)).not.toContain('ant-menu-item-disabled');
    expect(html.split(actions.busyHint).length - 1).toBe(2);
  });

  it('有推送目标且它说能推才出推送项（排在删除之前，标题由目标给）；提交中的项不可再点', () => {
    const html = render({ pushEnabled: true, pushLabel: FAKE_PUSH_WORDS.action, pending: { push: true, delete: true } });
    expect(html.indexOf(`>${FAKE_PUSH_WORDS.action}<`)).toBeGreaterThan(html.indexOf(`>${actions.archive}<`));
    expect(html.indexOf(`>${FAKE_PUSH_WORDS.action}<`)).toBeLessThan(html.indexOf(`>${actions.delete}<`));
    expect(itemTag(html, FAKE_PUSH_WORDS.action)).toContain('ant-menu-item-disabled');
    expect(itemTag(html, actions.delete)).toContain('ant-menu-item-disabled');
  });
});
