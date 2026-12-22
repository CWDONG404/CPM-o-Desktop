/**
 * 新版本提示（仅桌面客户端生效）：启动 8 秒后首检，之后每 6 小时一次；页面回到前台且距上次检查超过
 * 30 分钟再检一次。有新版且未被「跳过此版本」「稍后」压着时，右下角常驻通知：
 * 「立即更新」→ /settings?group=about&update=1（关于页自动开始下载）/「稍后」/「跳过此版本」（都落 localStorage）。
 *
 * 「稍后」与「跳过此版本」的区别：
 * - 跳过此版本：永久按版本号记住，只记一个，更新的版本照常提示；
 * - 稍后：把**这一个版本**压 24 小时（落 localStorage，所以整页重载、切 Coding 前台再回来都还压着）。
 *   0.2.61 以前「稍后」只 destroy 通知、不落任何状态，叠加 6 小时轮询 + 回前台 30 分钟复检 +
 *   每次整页重载后的 8 秒首检，同一个版本会反复弹——这正是用户报的「老提示」。
 *   右上角的 × 与「稍后」同义（用户主动关掉 = 现在不想看）；点「立即更新」「跳过此版本」不写静默期。
 */
import { useEffect, useRef } from 'react';
import { Button, Space, Typography, notification } from 'antd';
import { CloudDownloadOutlined } from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { checkAppUpdate, type AppUpdateCheck } from '../api/app';
import { useAppInfo } from '../desktop/useAppInfo';
import { useMessages } from '../i18n/messages';
import { shouldNotify, skipVersion, snoozeVersion } from '../desktop/updateReminder';
import { ACCENT, TEXT_SECONDARY } from '../theme/tokens';

const FIRST_CHECK_DELAY_MS = 8_000;
const CHECK_INTERVAL_MS = 6 * 60 * 60_000;
const FOREGROUND_RECHECK_MS = 30 * 60_000;
const NOTES_PREVIEW_CHARS = 140;

/** 更新说明摘要：丢掉标题行、去掉行首列表/引用标记与强调符号，逐条用「；」连成一两行。 */
export function notesPreview(notes: string): string {
  const lines = notes.split('\n').map((line) => line.trim()).filter((line) => line !== '');
  const body = lines.filter((line) => !/^#{1,6}\s/.test(line));
  const plain = (body.length > 0 ? body : lines)
    .map((line) => line.replace(/^(?:#{1,6}\s+|[-*+]\s+|>\s?|\d+\.\s+)/, ''))
    .join('；')
    .replace(/\*\*|__|[*`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > NOTES_PREVIEW_CHARS ? `${plain.slice(0, NOTES_PREVIEW_CHARS)}…` : plain;
}

export function UpdateNotice() {
  const info = useAppInfo();
  const desktop = info.data?.desktop === true;
  const navigate = useNavigate();
  const [api, holder] = notification.useNotification({ placement: 'bottomRight' });
  const lastCheckRef = useRef(0);
  const openKeyRef = useRef<string | null>(null);
  // BrowserRouter 下 navigate 随路由变化换引用：放 ref 里，免得每次切页都重置检查定时器
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const apiRef = useRef(api);
  apiRef.current = api;
  // 文案同理放 ref：语言切换不重置检查定时器（已弹出的通知维持弹出时的语言）
  const m = useMessages();
  const messagesRef = useRef(m);
  messagesRef.current = m;

  useEffect(() => {
    if (!desktop) return undefined;
    let disposed = false;
    const notifier = apiRef.current;

    const show = (result: AppUpdateCheck): void => {
      const latest = result.latest;
      if (latest === null) return;
      const key = `app-update-${latest.version}`;
      if (openKeyRef.current === key) return; // 同一版本的通知还开着
      openKeyRef.current = key;
      // 按钮已经表过态（立即更新 / 跳过此版本 / 稍后）：onClose 不要再按「稍后」处理一遍
      let settled = false;
      const close = (): void => {
        settled = true;
        notifier.destroy(key);
        openKeyRef.current = null;
      };
      const preview = notesPreview(latest.notes);
      const t = messagesRef.current.shell.update;
      notifier.open({
        key,
        duration: 0,
        icon: <CloudDownloadOutlined style={{ color: ACCENT }} />,
        message: t.found(latest.version),
        description: (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <Typography.Text style={{ fontSize: 12.5 }}>
              {t.current(result.current)}
              {latest.pubDate !== null ? ` · ${t.publishedOn(latest.pubDate.slice(0, 10))}` : ''}
            </Typography.Text>
            {preview !== '' && <span style={{ fontSize: 12, color: TEXT_SECONDARY, lineHeight: 1.6 }}>{preview}</span>}
          </div>
        ),
        actions: (
          <Space size={6}>
            <Button
              size="small"
              type="text"
              onClick={() => {
                skipVersion(latest.version);
                close();
              }}
            >
              {t.skipVersion}
            </Button>
            <Button
              size="small"
              autoInsertSpace={false}
              onClick={() => {
                snoozeVersion(latest.version);
                close();
              }}
            >
              {t.later}
            </Button>
            <Button
              size="small"
              type="primary"
              onClick={() => {
                close();
                navigateRef.current('/settings?group=about&update=1');
              }}
            >
              {t.updateNow}
            </Button>
          </Space>
        ),
        onClose: () => {
          openKeyRef.current = null;
          // 右上角的 × ：等同「稍后」
          if (!settled) snoozeVersion(latest.version);
        },
      });
    };

    const check = async (): Promise<void> => {
      lastCheckRef.current = Date.now();
      try {
        const result = await checkAppUpdate();
        if (disposed || !shouldNotify(result)) return;
        show(result);
      } catch {
        // 检查失败不打扰：关于页「检查更新」会显示原因
      }
    };

    const firstTimer = window.setTimeout(() => void check(), FIRST_CHECK_DELAY_MS);
    const interval = window.setInterval(() => void check(), CHECK_INTERVAL_MS);
    const onForeground = (): void => {
      if (document.visibilityState !== 'visible') return;
      if (lastCheckRef.current === 0 || Date.now() - lastCheckRef.current < FOREGROUND_RECHECK_MS) return;
      void check();
    };
    document.addEventListener('visibilitychange', onForeground);
    window.addEventListener('focus', onForeground);
    return () => {
      disposed = true;
      window.clearTimeout(firstTimer);
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onForeground);
      window.removeEventListener('focus', onForeground);
    };
  }, [desktop]);

  return holder;
}
