/**
 * 摄像头打开失败的归类（纯函数：不碰 DOM、不出文案、不弹提示）：getUserMedia 抛出来的 DOMException.name
 * → 机器码，界面按码取文案与「下一步」（components/camera/CameraTroubleNotice）。
 * 与麦克风侧 utils/voiceMedia.micErrorOf 同一套写法。
 *
 * 为什么要分类：macOS 上系统层（TCC）的拒绝是**粘**的——用户点过一次「不允许」后系统再也不弹窗，
 * 唯一出路是去「系统设置 › 隐私与安全性 › 摄像头」打开；而「没插摄像头」「被别的程序占着」「所选设备没了」
 * 的出路完全不同。全都糊成一句「打不开摄像头：<英文 DOMException>」等于没告诉用户任何事。
 */

/** 摄像头打不开的机器码（全集；界面文案表按它全覆盖）。 */
export const CAMERA_OPEN_ERROR_CODES = ['camera-denied', 'camera-missing', 'camera-busy', 'camera-constraint', 'camera-failed'] as const;
export type CameraOpenErrorCode = (typeof CAMERA_OPEN_ERROR_CODES)[number];

/** 机器码去掉 `camera-` 前缀 = 文案表 chat.cameraTrouble 各张表的键（照 AppDesktopErrorKey 的写法）。 */
export type CameraTroubleKey = CameraOpenErrorCode extends `camera-${infer K}` ? K : never;

export function cameraTroubleKeyOf(code: CameraOpenErrorCode): CameraTroubleKey {
  return code.slice('camera-'.length) as CameraTroubleKey;
}

/** 失败对象上的 name（DOMException / Error；非对象一律空串 → 归到兜底码）。 */
function errorName(cause: unknown): string {
  return typeof cause === 'object' && cause !== null ? String((cause as { name?: unknown }).name ?? '') : '';
}

/**
 * getUserMedia 失败 → 机器码。
 * - 权限被拒（系统没给本应用 / 页面没给本站）：NotAllowedError、SecurityError（老 Chrome 的 PermissionDeniedError 同义）；
 * - 没有摄像头：NotFoundError（老写法 DevicesNotFoundError）；
 * - 设备在但打不开（被别的程序占着 / 驱动没起来）：NotReadableError（老写法 TrackStartError）；
 * - 约束满足不了（点名的那个摄像头不在了：deviceId exact 落空）：OverconstrainedError（老写法 ConstraintNotSatisfiedError）；
 * - 其余（含没有 name 的普通 Error）：兜底码。
 */
export function cameraErrorOf(cause: unknown): CameraOpenErrorCode {
  switch (errorName(cause)) {
    case 'NotAllowedError':
    case 'SecurityError':
    case 'PermissionDeniedError':
      return 'camera-denied';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return 'camera-missing';
    case 'NotReadableError':
    case 'TrackStartError':
      return 'camera-busy';
    case 'OverconstrainedError':
    case 'ConstraintNotSatisfiedError':
      return 'camera-constraint';
    default:
      return 'camera-failed';
  }
}
