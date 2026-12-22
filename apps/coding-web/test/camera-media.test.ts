/**
 * 摄像头失败归类（utils/cameraMedia，纯函数）：getUserMedia 抛的 DOMException.name → 机器码。
 * 分得出类才给得出不同的下一步——权限被拒要去系统设置（macOS 拒过一次就不再弹窗），
 * 没摄像头要插一个，被占用要关掉占着它的程序，这几件事不能糊成同一句话。
 * 另：每个机器码在本前台支持的语言（zh-CN / en）里都有标题 / 正文 / 短原因（文案全覆盖，不留空）。
 */
import { describe, expect, it } from 'vitest';

import { CAMERA_OPEN_ERROR_CODES, cameraErrorOf, cameraTroubleKeyOf } from '../src/utils/cameraMedia';
import { LOCALES } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';

/** 浏览器真实抛的形状：DOMException（Node 自带）。 */
const dom = (name: string, text = 'denied'): DOMException => new DOMException(text, name);

describe('cameraErrorOf', () => {
  it('权限被拒：NotAllowedError / SecurityError / 老 Chrome 的 PermissionDeniedError', () => {
    expect(cameraErrorOf(dom('NotAllowedError'))).toBe('camera-denied');
    expect(cameraErrorOf(dom('SecurityError'))).toBe('camera-denied');
    expect(cameraErrorOf(dom('PermissionDeniedError'))).toBe('camera-denied');
  });

  it('没有摄像头 / 被占用 / 约束落空各自成类，不混进「权限被拒」', () => {
    expect(cameraErrorOf(dom('NotFoundError'))).toBe('camera-missing');
    expect(cameraErrorOf(dom('DevicesNotFoundError'))).toBe('camera-missing');
    expect(cameraErrorOf(dom('NotReadableError'))).toBe('camera-busy');
    expect(cameraErrorOf(dom('TrackStartError'))).toBe('camera-busy');
    expect(cameraErrorOf(dom('OverconstrainedError'))).toBe('camera-constraint');
    expect(cameraErrorOf(dom('ConstraintNotSatisfiedError'))).toBe('camera-constraint');
  });

  it('认不出的一律兜底码（普通 Error / 字符串 / null 都不抛）', () => {
    expect(cameraErrorOf(new Error('Permission denied'))).toBe('camera-failed');
    expect(cameraErrorOf(dom('AbortError'))).toBe('camera-failed');
    expect(cameraErrorOf('boom')).toBe('camera-failed');
    expect(cameraErrorOf(null)).toBe('camera-failed');
    expect(cameraErrorOf(undefined)).toBe('camera-failed');
  });

  it('机器码 → 文案键 = 去掉 camera- 前缀', () => {
    expect(cameraTroubleKeyOf('camera-denied')).toBe('denied');
    expect(CAMERA_OPEN_ERROR_CODES.map(cameraTroubleKeyOf)).toEqual(['denied', 'missing', 'busy', 'constraint', 'failed']);
  });
});

describe('摄像头指路文案', () => {
  it('每种语言：每个机器码都有标题 / 正文 / 短原因，且各不相同（没有「全都指向系统设置」的糊弄）', () => {
    for (const locale of LOCALES) {
      const words = getMessages(locale).chat.cameraTrouble;
      const bodies = new Set<string>();
      for (const code of CAMERA_OPEN_ERROR_CODES) {
        const key = cameraTroubleKeyOf(code);
        expect(words.title[key], `${locale}.${key}`).not.toBe('');
        expect(words.body[key], `${locale}.${key}`).not.toBe('');
        expect(words.reason[key], `${locale}.${key}`).not.toBe('');
        bodies.add(words.body[key]);
      }
      expect(bodies.size, `${locale} 正文应逐类不同`).toBe(CAMERA_OPEN_ERROR_CODES.length);
      // 权限被拒时「去哪儿开」：桌面三系统 + 浏览器各一句
      for (const guide of ['mac', 'windows', 'linux', 'browser'] as const) expect(words.where[guide], `${locale}.where.${guide}`).not.toBe('');
      for (const os of ['mac', 'windows'] as const) expect(words.openSettings[os], `${locale}.openSettings.${os}`).not.toBe('');
      expect(typeof words.openFailed('x')).toBe('string');
    }
  });
});
