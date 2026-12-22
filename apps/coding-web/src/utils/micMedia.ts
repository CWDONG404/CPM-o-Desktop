/**
 * 麦克风打开失败的归类（纯函数：不碰 DOM、不出文案、不弹提示）：getUserMedia 抛出来的 DOMException.name
 * → 机器码，界面按码取文案与「下一步」（components/microphone/MicTroubleNotice）。
 * 与摄像头侧 utils/cameraMedia.cameraErrorOf 同一套写法。
 *
 * 为什么要分类：macOS 上系统层（TCC）的拒绝是**粘**的——用户点过一次「不允许」后系统再也不弹窗，
 * 唯一出路是去「系统设置 › 隐私与安全性 › 麦克风」打开；而「没接麦克风」「被别的程序占着」「其它失败」
 * 的出路完全不同。全都糊成一句「打不开麦克风：<英文 DOMException>」等于没告诉用户任何事。
 */

/** 麦克风打不开的机器码（全集；界面文案表按它全覆盖）。 */
export const MIC_OPEN_ERROR_CODES = ['mic-denied', 'mic-missing', 'mic-busy', 'mic-failed'] as const;
export type MicOpenErrorCode = (typeof MIC_OPEN_ERROR_CODES)[number];

/** 机器码去掉 `mic-` 前缀 = 文案表 chat.micTrouble 各张表的键（照 CameraTroubleKey 的写法）。 */
export type MicTroubleKey = MicOpenErrorCode extends `mic-${infer K}` ? K : never;

export function micTroubleKeyOf(code: MicOpenErrorCode): MicTroubleKey {
  return code.slice('mic-'.length) as MicTroubleKey;
}

/** 失败对象上的 name（DOMException / Error；非对象一律空串 → 归到兜底码）。 */
function errorName(cause: unknown): string {
  return typeof cause === 'object' && cause !== null ? String((cause as { name?: unknown }).name ?? '') : '';
}

/**
 * getUserMedia 失败 → 机器码。
 * - 权限被拒（系统没给本应用 / 页面没给本站）：NotAllowedError、SecurityError（老 Chrome 的 PermissionDeniedError 同义）；
 * - 没有麦克风 / 点名的那个不在了：NotFoundError（老写法 DevicesNotFoundError）、OverconstrainedError（deviceId exact 落空）；
 * - 设备在但打不开（被别的程序占着 / 驱动没起来）：NotReadableError（老写法 TrackStartError）；
 * - 其余（含没有 name 的普通 Error）：兜底码。
 */
export function micErrorOf(cause: unknown): MicOpenErrorCode {
  switch (errorName(cause)) {
    case 'NotAllowedError':
    case 'SecurityError':
    case 'PermissionDeniedError':
      return 'mic-denied';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
    case 'OverconstrainedError':
      return 'mic-missing';
    case 'NotReadableError':
    case 'TrackStartError':
      return 'mic-busy';
    default:
      return 'mic-failed';
  }
}
