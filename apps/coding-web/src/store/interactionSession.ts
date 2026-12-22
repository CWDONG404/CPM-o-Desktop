import { cameraErrorOf, cameraTroubleKeyOf, type CameraOpenErrorCode } from '../utils/cameraMedia';
import { micErrorOf, micTroubleKeyOf, type MicOpenErrorCode } from '../utils/micMedia';
  /**
   * 摄像头打不开（null = 没问题）：只存机器码，文案与「下一步」由 components/camera/CameraTroubleNotice 按码渲染
   * （权限被拒时给「打开摄像头权限设置」按钮）。seq = 第几次失败，同一种失败再来一次也会重新提示。
   * 打开成功即清空。
   */
  cameraTrouble: { code: CameraOpenErrorCode; seq: number } | null;
  /**
   * 麦克风打不开（null = 没问题）：只存机器码，文案与「下一步」由 components/microphone/MicTroubleNotice 按码渲染
   * （权限被拒时给「打开麦克风权限设置」按钮）。seq = 第几次失败，同一种失败再来一次也会重新提示。
   * 打开成功即清空。
   */
  micTrouble: { code: MicOpenErrorCode; seq: number } | null;
   * 协议不支持时服务端静默丢弃——输入框是否可用看 session.textChannel（后端按协议 + 本会话工具调用开关给出），这里不判协议。
  /** 用户读过摄像头打不开的指路（关掉通知）：清掉 cameraTrouble，不影响采集。 */
  dismissCameraTrouble(): void;
  /** 用户读过麦克风打不开的指路（关掉通知）：清掉 micTrouble，不影响采集。 */
  dismissMicTrouble(): void;
/**
 * 摄像头打不开的一句短原因（嵌进「打不开摄像头：<原因>；先只共享屏幕」）：按机器码取，
 * 不再把英文 DOMException 原文甩给用户；完整的「下一步怎么办」在 CameraTroubleNotice。
 */
function cameraTroubleReason(code: CameraOpenErrorCode): string {
  return getMessages(useLocaleStore.getState().locale).chat.cameraTrouble.reason[cameraTroubleKeyOf(code)];
}

  /**
   * 摄像头打不开：归类成机器码存进 state（界面据此常驻指路，权限被拒时给「打开摄像头权限设置」按钮）。
   * seq 单调递增——同一种失败连着来也要重新提示，否则用户点一次按钮却什么都不发生。
   */
  const noteCameraTrouble = (cause: unknown): CameraOpenErrorCode => {
    const code = cameraErrorOf(cause);
    set((state) => ({ cameraTrouble: { code, seq: (state.cameraTrouble?.seq ?? 0) + 1 } }));
    return code;
  };

  /** 摄像头开起来了：撤掉之前的指路。 */
  const clearCameraTrouble = (): void => {
    if (get().cameraTrouble !== null) set({ cameraTrouble: null });
  };

  /**
   * 麦克风打不开：归类成机器码存进 state（界面据此常驻指路，权限被拒时给「打开麦克风权限设置」按钮）。
   * seq 单调递增——同一种失败连着来也要重新提示。
   */
  const noteMicTrouble = (cause: unknown): MicOpenErrorCode => {
    const code = micErrorOf(cause);
    set((state) => ({ micTrouble: { code, seq: (state.micTrouble?.seq ?? 0) + 1 } }));
    return code;
  };

  /** 麦克风开起来了：撤掉之前的指路。 */
  const clearMicTrouble = (): void => {
    if (get().micTrouble !== null) set({ micTrouble: null });
  };

      noteCameraTrouble(cause);
    clearCameraTrouble();
    cameraTrouble: null,
    micTrouble: null,
        clearMicTrouble();
        const micWords = getMessages(useLocaleStore.getState().locale).chat.micTrouble;
        const code = noteMicTrouble(cause);
        set({ error: micWords.connectFailed(micWords.reason[micTroubleKeyOf(code)]) });
        clearCameraTrouble();
        // 只记机器码：怎么说、给不给「打开系统设置」按钮，由 CameraTroubleNotice 决定
        noteCameraTrouble(cause);
        clearCameraTrouble();
        // 这一条说的是「退化成只共享屏幕」（屏幕那路还好着）；怎么把摄像头弄回来由 CameraTroubleNotice 指路
        void message.warning(videoWords().cameraFailedScreenOnly(cameraTroubleReason(noteCameraTrouble(cause))), 6);
    dismissCameraTrouble() {
      clearCameraTrouble();
    },

    dismissMicTrouble() {
      clearMicTrouble();
    },

        clearMicTrouble();
