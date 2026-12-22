/**
 * 麦克风打不开的指路（components/microphone/MicTroubleNotice 的纯视图，静态渲染 + 元素树）：
 * - 权限被拒 + 桌面客户端（macOS / Windows）：正文 + 「去哪儿开」+ **一个能点的「打开麦克风权限设置」按钮**
 *   （这是本次修复的要害：macOS 上系统拒过一次就不再弹授权窗，没有这个按钮用户只能一直撞墙）；
 * - 权限被拒 + Linux 桌面客户端 / 浏览器里：服务端给不了这个动作，退化成**纯文字**指引，不出按钮也不报错；
 * - 其余几类（没麦克风 / 被占用 / 选中的设备没了）：各说各的下一步，**不往系统设置引**。
 * 本仓前端测试没有 DOM：整体看静态标记，可点与否直接调函数拿元素树。
 */
import React, { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Button } from 'antd';
import { describe, expect, it, vi } from 'vitest';

// 本仓前端测试没有 DOM：语言 store 载入时就碰 window——先摆一个最小的 window
vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    location: { protocol: 'http:', host: '127.0.0.1', search: '' },
  };
});

import { MicTroubleNoticeView, type MicTroubleNoticeViewProps } from '../src/components/microphone/MicTroubleNotice';
import { getMessages } from '../src/i18n/messages';
import { MIC_OPEN_ERROR_CODES, micTroubleKeyOf, type MicOpenErrorCode } from '../src/utils/micMedia';

const zh = getMessages('zh-CN').chat.micTrouble;

type ButtonElement = ReactElement<{ onClick: () => void; children?: ReactNode }>;

/** 元素树里按谓词找（只展开宿主元素 / props 里的 children，不渲染组件内部）。 */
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

function props(patch: Partial<MicTroubleNoticeViewProps> = {}): MicTroubleNoticeViewProps {
  return {
    code: 'mic-denied',
    words: zh,
    guide: 'mac',
    settingsOs: 'mac',
    onOpenSettings: () => undefined,
    ...patch,
  };
}

const render = (patch: Partial<MicTroubleNoticeViewProps> = {}): string => renderToStaticMarkup(<MicTroubleNoticeView {...props(patch)} />);
const settingsButton = (patch: Partial<MicTroubleNoticeViewProps> = {}): ButtonElement | undefined =>
  find(MicTroubleNoticeView(props(patch)), (element) => element.type === Button) as ButtonElement | undefined;

describe('权限被拒：给得出一条能走通的路', () => {
  it('桌面客户端 macOS：正文 + 「去哪儿开」 + 可点的「打开麦克风权限设置」按钮', () => {
    const markup = render();
    expect(markup).toContain(zh.body.denied);
    expect(markup).toContain(zh.where.mac);
    expect(markup).toContain(zh.openSettings.mac);
    const button = settingsButton();
    expect(button).toBeDefined();
    let opened = 0;
    const clicked = settingsButton({ onOpenSettings: () => (opened += 1) });
    clicked?.props.onClick();
    expect(opened).toBe(1);
  });

  it('桌面客户端 Windows：按钮在，措辞换成 Windows 自己的叫法', () => {
    const markup = render({ guide: 'windows', settingsOs: 'windows' });
    expect(markup).toContain(zh.where.windows);
    expect(markup).toContain(zh.openSettings.windows);
    expect(settingsButton({ guide: 'windows', settingsOs: 'windows' })).toBeDefined();
  });

  it('Linux 桌面客户端 / 浏览器里：服务端给不了这个动作 → 只给文字指引，不出按钮也不报错', () => {
    for (const guide of ['linux', 'browser'] as const) {
      const markup = render({ guide, settingsOs: null });
      expect(markup).toContain(zh.body.denied);
      expect(markup).toContain(zh.where[guide]);
      expect(markup).not.toContain(zh.openSettings.mac);
      expect(settingsButton({ guide, settingsOs: null })).toBeUndefined();
    }
  });
});

describe('其余几类：各说各的下一步', () => {
  const OTHERS = MIC_OPEN_ERROR_CODES.filter((code) => code !== 'mic-denied');

  it('没麦克风 / 被占用 / 选中的设备没了 / 兜底：正文是本类的那句，不出系统设置按钮、不说「去哪儿开」', () => {
    for (const code of OTHERS as readonly MicOpenErrorCode[]) {
      const markup = render({ code });
      expect(markup, code).toContain(zh.body[micTroubleKeyOf(code)]);
      expect(markup, code).not.toContain(zh.where.mac);
      expect(settingsButton({ code }), code).toBeUndefined();
    }
  });
});
