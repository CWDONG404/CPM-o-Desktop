/**
 * 麦克风打不开的指路（全局挂一份，App.tsx）：store 把 getUserMedia 的失败归类成机器码
 * （store/interactionSession.micTrouble ← utils/micMedia.micErrorOf），这里按码弹一条**常驻**通知
 * （duration: 0，右下角，不自己消失）——之前只有一条 3 秒的 toast，用户还没看清就没了，更别说照着做。
 *
 * 为什么必须给按钮：macOS 上麦克风权限被系统拒过一次就再也不弹授权窗（TCC 记住了），用户点多少次「打开麦克风」
 * 都只会再拿到同一个 NotAllowedError，唯一出路是去「系统设置 › 隐私与安全性 › 麦克风」打开。所以**权限被拒**这一类
 * 给一键打开那张设置页的按钮（桌面客户端 macOS / Windows；Linux 没有统一入口、浏览器里是页面权限，退化成文字指引）。
 * 其余几类的出路各不相同（插一个麦克风 / 关掉占着它的程序 / 改选设备），正文直接说那件事，不往系统设置引。
 *
 * 文案全在 messages.chat.micTrouble（按机器码取），这里只做「按码选哪条、给不给按钮」。
 * 视图 MicTroubleNoticeView 是纯函数（静态渲染进通知后仍可点），test/mic-trouble-notice.test.tsx 直接调它拿元素树。
 */
import { useEffect, useRef } from 'react';
import { Button, Typography, message, notification } from 'antd';
import { SettingOutlined } from '@ant-design/icons';
import { openMicrophoneSettings } from '../../api/system';
import { microphoneSettingsOsOf, desktopActionReason, hostOsOf, type MicrophoneSettingsOs, type HostOs } from '../../desktop/platform';
import { useAppInfo } from '../../desktop/useAppInfo';
import { useMessages, type Messages } from '../../i18n/messages';
import { useInteractionSessionStore } from '../../store/interactionSession';
import { micTroubleKeyOf, type MicOpenErrorCode } from '../../utils/micMedia';
import { TEXT_SECONDARY } from '../../theme/tokens';

type Words = Messages['chat']['micTrouble'];

/** 通知的 key：同一时刻只留一条（同一种失败再来一次会就地刷新 / 重新弹出）。 */
const NOTICE_KEY = 'mic-trouble';

/**
 * 这条通知的标记类名：全屏演示期间全局通知一律藏起来（产品口径，见 chat/VideoPresentOverlay），
 * 但「麦克风打不开」正是**声音本身**出了问题、而且演示时最可能当场发生，藏掉等于让用户听不到任何声音——
 * 演示层按这个类名给它开个口子。
 */
export const MIC_TROUBLE_NOTICE_CLASS = 'cpm-mic-trouble-notice';

export interface MicTroubleNoticeViewProps {
  code: MicOpenErrorCode;
  words: Words;
  /** 「去哪儿开」那句按谁说：桌面客户端 = 它所在的系统，浏览器里 = 页面权限。 */
  guide: HostOs | 'browser';
  /** 能一键打开麦克风权限设置的系统；null = 给不了按钮（Linux 桌面客户端 / 浏览器里），只留文字指引。 */
  settingsOs: MicrophoneSettingsOs | null;
  onOpenSettings(): void;
}

/** 通知正文：这一类是怎么回事 + 下一步；权限被拒时再加「去哪儿开」和（能给的话）一键打开的按钮。 */
export function MicTroubleNoticeView({ code, words, guide, settingsOs, onOpenSettings }: MicTroubleNoticeViewProps) {
  const key = micTroubleKeyOf(code);
  // 只有「权限被拒」的出路是系统设置：没麦克风 / 被占用 / 设备没了点进去也没用
  const denied = code === 'mic-denied';
  return (
    <div className="cpm-mic-trouble" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <Typography.Text style={{ fontSize: 12.5, lineHeight: 1.6 }}>{words.body[key]}</Typography.Text>
      {denied && (
        <Typography.Text style={{ fontSize: 12, lineHeight: 1.6, color: TEXT_SECONDARY }}>{words.where[guide]}</Typography.Text>
      )}
      {denied && settingsOs !== null && (
        <Button size="small" type="primary" icon={<SettingOutlined />} autoInsertSpace={false} onClick={onOpenSettings} style={{ alignSelf: 'flex-start' }}>
          {words.openSettings[settingsOs]}
        </Button>
      )}
    </div>
  );
}

/** 全局挂载的那一份：盯住 store 的 micTrouble，有就弹常驻通知，麦克风开起来 / 用户关掉就撤。 */
export function MicTroubleNotice() {
  const trouble = useInteractionSessionStore((state) => state.micTrouble);
  const dismiss = useInteractionSessionStore((state) => state.dismissMicTrouble);
  const info = useAppInfo().data;
  // 桌面客户端 = 服务端就是本机，按它的系统措辞；/app/info 还没回来时先按浏览器说（回来后这条通知就地刷新）
  const desktopOs: HostOs | null = info?.desktop === true ? hostOsOf(info.platform) : null;
  const guide: HostOs | 'browser' = desktopOs ?? 'browser';
  const settingsOs = desktopOs !== null ? microphoneSettingsOsOf(desktopOs) : null;
  const [api, holder] = notification.useNotification({ placement: 'bottomRight' });
  // api / 文案 / 清理动作放 ref：语言切换不重弹（已弹出的通知维持弹出时的语言）
  const apiRef = useRef(api);
  apiRef.current = api;
  const m = useMessages();
  const messagesRef = useRef(m);
  messagesRef.current = m;
  const dismissRef = useRef(dismiss);
  dismissRef.current = dismiss;

  const code = trouble?.code;
  const seq = trouble?.seq ?? 0;
  useEffect(() => {
    const notifier = apiRef.current;
    if (code === undefined) {
      notifier.destroy(NOTICE_KEY);
      return;
    }
    const words = messagesRef.current.chat.micTrouble;
    notifier.error({
      key: NOTICE_KEY,
      className: MIC_TROUBLE_NOTICE_CLASS,
      duration: 0, // 常驻：这是要照着做的事，3 秒的 toast 根本来不及看
      message: words.title[micTroubleKeyOf(code)],
      description: (
        <MicTroubleNoticeView
          code={code}
          words={words}
          guide={guide}
          settingsOs={settingsOs}
          onOpenSettings={() => {
            openMicrophoneSettings().catch((cause: unknown) => void message.error(words.openFailed(desktopActionReason(cause, messagesRef.current.desktop.errors))));
          }}
        />
      ),
      onClose: () => dismissRef.current(),
    });
    // seq 进 deps：同一种失败再来一次也要重新弹（用户可能已经关掉上一条）
  }, [code, seq, guide, settingsOs]);

  return holder;
}
