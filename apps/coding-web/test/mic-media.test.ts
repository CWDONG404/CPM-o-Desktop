/**
 * 麦克风打开失败的归类（utils/micMedia，纯函数）：getUserMedia 抛的 DOMException.name → 机器码。
 * 分得出类才给得出不同的下一步——权限被拒要去系统设置（macOS 拒过一次就不再弹窗），
 * 没麦克风要接一个，被占用要关掉占着它的程序，这几件事不能糊成同一句话。
 * 另：每个机器码在六种语言里都有标题 / 正文 / 短原因（文案全覆盖，不留空）。
 */
import { describe, expect, it } from 'vitest';

import { MIC_OPEN_ERROR_CODES, micErrorOf, micTroubleKeyOf } from '../src/utils/micMedia';
import { LOCALES } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';

const dom = (name: string, text = 'denied'): DOMException => new DOMException(text, name);

describe('micErrorOf', () => {
  it('权限被拒：NotAllowedError / SecurityError / 老 Chrome 的 PermissionDeniedError', () => {
    expect(micErrorOf(dom('NotAllowedError'))).toBe('mic-denied');
    expect(micErrorOf(dom('SecurityError'))).toBe('mic-denied');
    expect(micErrorOf(dom('PermissionDeniedError'))).toBe('mic-denied');
  });

  it('没有麦克风 / 被占用各自成类，不混进「权限被拒」', () => {
    expect(micErrorOf(dom('NotFoundError'))).toBe('mic-missing');
    expect(micErrorOf(dom('DevicesNotFoundError'))).toBe('mic-missing');
    expect(micErrorOf(dom('OverconstrainedError'))).toBe('mic-missing');
    expect(micErrorOf(dom('NotReadableError'))).toBe('mic-busy');
    expect(micErrorOf(dom('TrackStartError'))).toBe('mic-busy');
  });

  it('认不出的一律兜底码（普通 Error / 字符串 / null 都不抛）', () => {
    expect(micErrorOf(new Error('Permission denied'))).toBe('mic-failed');
    expect(micErrorOf(dom('AbortError'))).toBe('mic-failed');
    expect(micErrorOf('boom')).toBe('mic-failed');
    expect(micErrorOf(null)).toBe('mic-failed');
    expect(micErrorOf(undefined)).toBe('mic-failed');
  });

  it('机器码 → 文案键 = 去掉 mic- 前缀', () => {
    expect(micTroubleKeyOf('mic-denied')).toBe('denied');
    expect(MIC_OPEN_ERROR_CODES.map(micTroubleKeyOf)).toEqual(['denied', 'missing', 'busy', 'failed']);
  });
});

describe('麦克风指路文案', () => {
  it('六种语言：每个机器码都有标题 / 正文 / 短原因，且各不相同（没有「全都指向系统设置」的糊弄）', () => {
    for (const locale of LOCALES) {
      const words = getMessages(locale).chat.micTrouble;
      const bodies = new Set<string>();
      for (const code of MIC_OPEN_ERROR_CODES) {
        const key = micTroubleKeyOf(code);
        expect(words.title[key], `${locale}.${key}`).not.toBe('');
        expect(words.body[key], `${locale}.${key}`).not.toBe('');
        expect(words.reason[key], `${locale}.${key}`).not.toBe('');
        bodies.add(words.body[key]);
      }
      expect(bodies.size, `${locale} 正文应逐类不同`).toBe(MIC_OPEN_ERROR_CODES.length);
      for (const guide of ['mac', 'windows', 'linux', 'browser'] as const) expect(words.where[guide], `${locale}.where.${guide}`).not.toBe('');
      for (const os of ['mac', 'windows'] as const) expect(words.openSettings[os], `${locale}.openSettings.${os}`).not.toBe('');
      expect(typeof words.openFailed('x')).toBe('string');
    }
  });
});
