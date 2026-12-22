/**
 * 桌面桥把外链交给系统浏览器（desktop/bridge.openExternalUrl → POST /app/open-external）：
 * 打不开时（Linux 没装 xdg-open → app.opener_unavailable 等）弹一条按机器码渲染的提示、不抛——不再「点了没反应」；
 * 打开成功不提示；浏览器里（非桌面）不走服务端。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const g = globalThis as Record<string, unknown>;
  g.window ??= { location: { href: 'http://127.0.0.1:46300/chat', origin: 'http://127.0.0.1:46300', protocol: 'http:', host: '127.0.0.1:46300', search: '' }, open: () => null };
});

const calls = vi.hoisted(() => ({ opened: [] as string[], errors: [] as string[], failWith: null as Error | null }));

vi.mock('../src/api/app', () => ({
  fetchAppInfo: async () => {
    throw new Error('not used');
  },
  openExternal: async (url: string) => {
    calls.opened.push(url);
    if (calls.failWith !== null) throw calls.failWith;
    return { opened: true, url };
  },
}));

vi.mock('antd', () => ({
  message: {
    error: (text: string) => {
      calls.errors.push(text);
    },
  },
}));

import { ApiError } from '../src/api/http';
import type { AppInfo } from '../src/api/app';
import { openExternalUrl, setCachedAppInfo } from '../src/desktop/bridge';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';

const words = getMessages('zh-CN').desktop;

beforeEach(() => {
  calls.opened.length = 0;
  calls.errors.length = 0;
  calls.failWith = null;
  useLocaleStore.setState({ preference: 'zh-CN', locale: 'zh-CN' });
  setCachedAppInfo({ desktop: true, platform: 'linux' } as AppInfo);
});

describe('openExternalUrl（桌面模式）', () => {
  it('成功：交给服务端打开绝对地址，不提示', async () => {
    await openExternalUrl('https://example.com/a');
    expect(calls.opened).toEqual(['https://example.com/a']);
    expect(calls.errors).toEqual([]);
  });

  it('服务端回机器码（Linux 没有 xdg-open）：提示按机器码渲染、不抛', async () => {
    calls.failWith = new ApiError('app.opener_unavailable', 500, '/app/open-external');
    await expect(openExternalUrl('https://example.com/b')).resolves.toBeUndefined();
    expect(calls.errors).toEqual([words.openLinkFailed(words.errors.opener_unavailable)]);
  });

  it('非机器码的失败（网络断开）：原文兜底', async () => {
    calls.failWith = new Error('Failed to fetch');
    await openExternalUrl('https://example.com/c');
    expect(calls.errors).toEqual([words.openLinkFailed('Failed to fetch')]);
  });

  it('浏览器里（非桌面）不走服务端', async () => {
    setCachedAppInfo({ desktop: false, platform: 'linux' } as AppInfo);
    await openExternalUrl('https://example.com/d');
    expect(calls.opened).toEqual([]);
  });
});
