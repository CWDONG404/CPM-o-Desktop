/**
 * 界面语言 → 壳原生菜单语言的上报（desktop/menuLocale.ts）：有 __TAURI_INTERNALS__ 时把语言码 invoke 给
 * desktop_report_locale；没有（浏览器 / jsdom）静默 no-op；被拒（老壳没放行）也只吞掉，不影响页面。
 */
import { describe, expect, it, vi } from 'vitest';
import { reportMenuLocale, REPORT_LOCALE_COMMAND, type MenuLocaleHost } from '../src/desktop/menuLocale';

function fakeHost(calls: Array<{ cmd: string; args: Record<string, unknown> | undefined }>, failWith: Error | null = null): MenuLocaleHost {
  return {
    __TAURI_INTERNALS__: {
      invoke: (cmd: string, args?: Record<string, unknown>) => {
        calls.push({ cmd, args });
        if (failWith !== null) return Promise.reject(failWith);
        return Promise.resolve(null);
      },
    },
  };
}

describe('reportMenuLocale', () => {
  it('壳里：把语言码原样 invoke 给 desktop_report_locale', async () => {
    const calls: Array<{ cmd: string; args: Record<string, unknown> | undefined }> = [];
    expect(reportMenuLocale('zh-CN', fakeHost(calls))).toBe(true);
    expect(calls).toEqual([{ cmd: REPORT_LOCALE_COMMAND, args: { locale: 'zh-CN' } }]);
  });

  it('浏览器（没有 __TAURI_INTERNALS__）：no-op 返回 false，不抛', () => {
    expect(reportMenuLocale('en', {})).toBe(false);
  });

  it('壳拒绝（老壳没这条命令 / 权限没放行）：吞掉错误不抛', async () => {
    const calls: Array<{ cmd: string; args: Record<string, unknown> | undefined }> = [];
    expect(reportMenuLocale('fr', fakeHost(calls, new Error('command not allowed')))).toBe(true);
    // Promise 里吞错误：等一个微任务，不该变成 unhandled rejection
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toHaveLength(1);
  });

  it('invoke 抛同步异常也吞掉（windowShell 同款保险）', () => {
    const host: MenuLocaleHost = {
      __TAURI_INTERNALS__: {
        invoke: () => {
          throw new Error('bridge broken');
        },
      },
    };
    expect(() => reportMenuLocale('ja', host)).not.toThrow();
  });
});
