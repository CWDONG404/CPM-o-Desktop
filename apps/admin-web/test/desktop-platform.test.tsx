/**
 * 多平台（macOS / Windows / Linux）界面分支（desktop/platform.ts 与用到它的几处）——平台一律注入，不依赖跑测试的那台机器：
 * - hostOsOf：服务端 process.platform → mac / windows / linux（darwin / win32 之外按 Linux）；能一键打开声音设置的只有 mac / windows；
 * - 桌面动作失败按机器码（AppDesktopErrorCode）渲染 messages.desktop.errors，非机器码原文兜底；六种语言全覆盖；
 * - 快捷键键名按浏览器所在机器：WKWebView（Mac）⌘、WebView2（Windows）/ WebKitGTK（Linux）Ctrl；设置左栏的 `⌘ ,` / `Ctrl ,`；
 * - 屏幕共享不可用的指路按系统各一句（Windows / Linux 不再说「macOS 15 以下」）；浏览器一句；
 * - 系统音频设备：服务端报 unsupported-platform（非 macOS）后不再轮询 / 重取，probe-failed 照常重取。
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { APP_DESKTOP_ERROR_CODES, type SystemAudioDevicesResult } from '@cpmo/protocol';
import { ApiError } from '../src/api/http';
import { SettingsNav } from '../src/components/settings/modal/SettingsNav';
import { buildSettingsSections } from '../src/components/settings/settingsSections';
import { screenShareHintFor } from '../src/desktop/compat';
import {
  appDesktopErrorCodeOf,
  cameraSettingsOsOf,
  desktopActionReason,
  hostOsOf,
  isMacClient,
  primaryModifierLabel,
  soundSettingsOsOf,
  systemSettingsOsOf,
  type ClientNavigator,
  type HostOs,
} from '../src/desktop/platform';
import { LOCALES, useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { systemDevicesWorthRefetching } from '../src/store/audioEcho';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN');
const OSES: readonly HostOs[] = ['mac', 'windows', 'linux'];

/** 三种桌面壳 WebView 的 navigator（照真实 UA 形态）。 */
const WKWEBVIEW_MAC: ClientNavigator = { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)' };
const WEBVIEW2_WINDOWS: ClientNavigator = {
  platform: 'Win32',
  userAgentData: { platform: 'Windows' },
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
};
const WEBKITGTK_LINUX: ClientNavigator = { platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Safari/605.1.15' };

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
});

describe('hostOsOf / soundSettingsOsOf', () => {
  it('darwin → mac、win32 → windows、其余（linux / freebsd）→ linux', () => {
    expect(hostOsOf('darwin')).toBe('mac');
    expect(hostOsOf('win32')).toBe('windows');
    expect(hostOsOf('linux')).toBe('linux');
    expect(hostOsOf('freebsd')).toBe('linux');
  });

  it('能一键打开声音设置的只有 macOS / Windows；Linux 不给按钮（服务端回 409 app.platform_unsupported）', () => {
    expect(soundSettingsOsOf('mac')).toBe('mac');
    expect(soundSettingsOsOf('windows')).toBe('windows');
    expect(soundSettingsOsOf('linux')).toBeNull();
  });

  it('摄像头权限设置同样只有 macOS / Windows 给得了按钮（Linux 退化成文字指引）', () => {
    expect(cameraSettingsOsOf('mac')).toBe('mac');
    expect(cameraSettingsOsOf('windows')).toBe('windows');
    expect(cameraSettingsOsOf('linux')).toBeNull();
    expect(systemSettingsOsOf(hostOsOf('darwin'))).toBe('mac');
  });
});

describe('桌面动作失败按机器码渲染', () => {
  it('ApiError.message 是机器码 → messages.desktop.errors；裸机器码也认；其它失败原文兜底', () => {
    const errors = zh.desktop.errors;
    expect(appDesktopErrorCodeOf(new ApiError('app.opener_unavailable', 500, '/app/reveal'))).toBe('app.opener_unavailable');
    expect(desktopActionReason(new ApiError('app.opener_unavailable', 500, '/app/reveal'), errors)).toBe(errors.opener_unavailable);
    expect(desktopActionReason(new ApiError('app.platform_unsupported', 409, '/app/open-system-settings'), errors)).toBe(errors.platform_unsupported);
    expect(desktopActionReason('app.opener_failed', errors)).toBe(errors.opener_failed);
    expect(appDesktopErrorCodeOf(new Error('Failed to fetch'))).toBeUndefined();
    expect(desktopActionReason(new Error('Failed to fetch'), errors)).toBe('Failed to fetch');
    // 老后端的中文原文照原样显示
    expect(desktopActionReason(new ApiError('在访达中显示失败：exit 1', 500, '/app/reveal'), errors)).toBe('在访达中显示失败：exit 1');
  });

  it('六种语言：每个机器码都有一句原因；三种系统的「在文件管理器中显示」各不相同', () => {
    for (const locale of LOCALES) {
      const words = getMessages(locale).desktop;
      for (const code of APP_DESKTOP_ERROR_CODES) {
        const text = desktopActionReason(code, words.errors);
        expect(text.trim(), `${locale} ${code}`).not.toBe('');
        expect(text, `${locale} ${code}`).not.toBe(code);
      }
      expect(new Set(OSES.map((os) => words.reveal[os])).size, locale).toBe(3);
      expect(words.revealFailed('x'), locale).toContain('x');
    }
  });

  it('Windows / Linux 的措辞不提访达（Finder）', () => {
    for (const locale of LOCALES) {
      const reveal = getMessages(locale).desktop.reveal;
      expect(reveal.windows, locale).not.toMatch(/Finder|访达/);
      expect(reveal.linux, locale).not.toMatch(/Finder|访达/);
    }
  });
});

describe('快捷键键名（按浏览器所在机器）', () => {
  it('WKWebView（Mac）→ ⌘；WebView2（Windows）/ WebKitGTK（Linux）→ Ctrl；读不到按 Ctrl', () => {
    expect(isMacClient(WKWEBVIEW_MAC)).toBe(true);
    expect(isMacClient({ userAgentData: { platform: 'macOS' } })).toBe(true);
    expect(isMacClient({ platform: 'iPad' })).toBe(true);
    expect(isMacClient(WEBVIEW2_WINDOWS)).toBe(false);
    expect(isMacClient(WEBKITGTK_LINUX)).toBe(false);
    // userAgentData.platform 为空串时回落 platform
    expect(isMacClient({ userAgentData: { platform: '' }, platform: 'MacIntel' })).toBe(true);
    expect(isMacClient(null)).toBe(false);
    expect(primaryModifierLabel(true)).toBe('⌘');
    expect(primaryModifierLabel(false)).toBe('Ctrl');
  });

  it('设置左栏快捷键提示：Mac `⌘ ,`、其它 `Ctrl ,`；六种语言都是函数且带上修饰键', () => {
    const sections = buildSettingsSections([], zh.settings);
    const mac = renderToStaticMarkup(<SettingsNav sections={sections} activeKey="models" onSelect={() => undefined} macClient />);
    expect(mac).toContain('>⌘ ,</kbd>');
    const other = renderToStaticMarkup(<SettingsNav sections={sections} activeKey="models" onSelect={() => undefined} macClient={false} />);
    expect(other).toContain('>Ctrl ,</kbd>');
    expect(other).not.toContain('⌘');
    for (const locale of LOCALES) {
      const shortcut = getMessages(locale).settings.modal.shortcut;
      expect(shortcut('Ctrl'), locale).toContain('Ctrl');
      expect(shortcut('⌘'), locale).toContain(',');
    }
  });
});

describe('屏幕共享不可用的指路', () => {
  it('桌面客户端按系统各一句，浏览器一句；Windows / Linux 不说「macOS 15 以下」', () => {
    const words = zh.desktop.screenShare;
    expect(screenShareHintFor(null, words)).toBe(words.browser);
    expect(screenShareHintFor('mac', words)).toContain('macOS 15');
    expect(screenShareHintFor('windows', words)).toBe(words.windows);
    expect(screenShareHintFor('linux', words)).toBe(words.linux);
    for (const locale of LOCALES) {
      const local = getMessages(locale).desktop.screenShare;
      expect(new Set([local.mac, local.windows, local.linux, local.browser]).size, locale).toBe(4);
      expect(local.windows, locale).not.toContain('macOS');
      expect(local.linux, locale).not.toContain('macOS');
    }
  });
});

describe('系统音频设备在非 macOS 上', () => {
  it('unsupported-platform 后不再轮询 / 重取；probe-failed、有数据、还没数据照常', () => {
    const unsupported: SystemAudioDevicesResult = { supported: false, platform: 'linux', reason: 'unsupported-platform', fetchedAt: 1 };
    const failed: SystemAudioDevicesResult = { supported: false, platform: 'darwin', reason: 'probe-failed', error: 'timeout', fetchedAt: 1 };
    const ok: SystemAudioDevicesResult = { supported: true, platform: 'darwin', defaultInput: null, defaultOutput: null, devices: [], fetchedAt: 1 };
    expect(systemDevicesWorthRefetching(unsupported)).toBe(false);
    expect(systemDevicesWorthRefetching({ ...unsupported, platform: 'win32' })).toBe(false);
    expect(systemDevicesWorthRefetching(failed)).toBe(true);
    expect(systemDevicesWorthRefetching(ok)).toBe(true);
    expect(systemDevicesWorthRefetching(undefined)).toBe(true);
  });
});
