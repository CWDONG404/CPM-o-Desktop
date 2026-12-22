/**
 * 安装包善后提示（仅桌面客户端）：更新装成功后，「下载」里那份安装包怎么处理。
 * 「装成功」只有新版本自己知道，所以由新版本首次启动来问：挂载 3 秒后查一次 GET /app/update/cleanup，
 * 有 pending（偏好=询问、版本对得上、文件还在）就右下角常驻通知：「已更新到 x.y.z」+ 文件名与大小 +
 * 「记住选择，以后不再询问」勾选 + [保留] [删除]。按钮走 POST /app/update/cleanup/resolve（勾了记住则同时把偏好
 * 固化成 delete / keep）；用户点 × 关闭按「保留、不记住」静默提交——服务端清掉记录，同一版本下次启动就不再问。
 * 偏好本身在设置 › 关于与更新 › 更新卡底部改（AboutPanel.InstallerCleanupPreference）。
 * 通知内容是 open() 时静态渲染的，勾选状态要能传到按钮，所以正文 + 勾选 + 按钮是一个内部带 useState 的子组件
 * （InstallerCleanupNoticeBody），它再渲染无状态的 InstallerCleanupNoticeView（测试直接调函数拿元素树）。
 */
import { useEffect, useRef, useState } from 'react';
import { Button, Checkbox, Space, Typography, message, notification } from 'antd';
import { CheckCircleOutlined } from '@ant-design/icons';
import { useQueryClient } from '@tanstack/react-query';
import { APP_UPDATE_CLEANUP_QUERY_KEY, fetchInstallerCleanup, resolvePendingInstaller, type AppPendingInstaller } from '../api/app';
import { useAppInfo } from '../desktop/useAppInfo';
import { useMessages, type Messages } from '../i18n/messages';
import { STATUS_OK } from '../theme/tokens';
import { formatBytes } from '../utils/formatBytes';

/** 比新版本提示（8 秒）早一点：装完第一眼就该看到，但别抢首屏渲染。 */
const FIRST_CHECK_DELAY_MS = 3_000;

type Words = Messages['shell']['installerCleanup'];
type CleanupAction = 'delete' | 'keep';

/** 安装包文件名：路径最后一段（服务端给的是绝对路径；不引 node path，前端只认 `/`）。 */
export function installerFileName(file: string): string {
  return file.slice(file.lastIndexOf('/') + 1);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface InstallerCleanupNoticeViewProps {
  pending: AppPendingInstaller;
  words: Words;
  remember: boolean;
  onRememberChange: (remember: boolean) => void;
  /** 正在提交哪个动作（按钮转圈、另一个禁用）；null = 空闲。 */
  busy: CleanupAction | null;
  onKeep: (remember: boolean) => void;
  onDelete: (remember: boolean) => void;
}

/** 无状态视图：正文 + 「记住选择」勾选 + [保留] [删除]。 */
export function InstallerCleanupNoticeView({ pending, words, remember, onRememberChange, busy, onKeep, onDelete }: InstallerCleanupNoticeViewProps) {
  const name = installerFileName(pending.file);
  const size = pending.size !== null ? formatBytes(pending.size) : '';
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <Typography.Text style={{ fontSize: 12.5, lineHeight: 1.6 }}>{words.leftover(name, size)}</Typography.Text>
      <Checkbox checked={remember} disabled={busy !== null} onChange={(event) => onRememberChange(event.target.checked)} style={{ fontSize: 12 }}>
        {words.remember}
      </Checkbox>
      <Space size={6} style={{ alignSelf: 'flex-end' }}>
        <Button size="small" autoInsertSpace={false} loading={busy === 'keep'} disabled={busy === 'delete'} onClick={() => onKeep(remember)}>
          {words.keep}
        </Button>
        <Button size="small" type="primary" autoInsertSpace={false} loading={busy === 'delete'} disabled={busy === 'keep'} onClick={() => onDelete(remember)}>
          {words.delete}
        </Button>
      </Space>
    </div>
  );
}

export interface InstallerCleanupNoticeBodyProps {
  pending: AppPendingInstaller;
  words: Words;
  /** 返回 Promise 时按钮转圈到结束；失败由调用方提示，这里只恢复可点（通知留着让用户再试）。 */
  onKeep: (remember: boolean) => void | Promise<void>;
  onDelete: (remember: boolean) => void | Promise<void>;
}

/** 带状态的正文：勾选与提交中状态都在这里，保证静态渲染进 notification 后仍可交互。 */
export function InstallerCleanupNoticeBody({ pending, words, onKeep, onDelete }: InstallerCleanupNoticeBodyProps) {
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState<CleanupAction | null>(null);
  const run = async (action: CleanupAction, handler: (remember: boolean) => void | Promise<void>): Promise<void> => {
    setBusy(action);
    try {
      await handler(remember);
    } finally {
      setBusy(null);
    }
  };
  return (
    <InstallerCleanupNoticeView
      pending={pending}
      words={words}
      remember={remember}
      onRememberChange={setRemember}
      busy={busy}
      onKeep={(value) => void run('keep', () => onKeep(value))}
      onDelete={(value) => void run('delete', () => onDelete(value))}
    />
  );
}

export function InstallerCleanupNotice() {
  const info = useAppInfo();
  const desktop = info.data?.desktop === true;
  const queryClient = useQueryClient();
  const [api, holder] = notification.useNotification({ placement: 'bottomRight' });
  // notification api / 文案放 ref：语言切换不重跑查询（已弹出的通知维持弹出时的语言）
  const apiRef = useRef(api);
  apiRef.current = api;
  const m = useMessages();
  const messagesRef = useRef(m);
  messagesRef.current = m;

  useEffect(() => {
    if (!desktop) return undefined;
    let disposed = false;
    const notifier = apiRef.current;
    const invalidate = (): void => void queryClient.invalidateQueries({ queryKey: APP_UPDATE_CLEANUP_QUERY_KEY });

    const show = (pending: AppPendingInstaller): void => {
      const key = `installer-cleanup-${pending.version}`;
      const t = messagesRef.current.shell.installerCleanup;
      const name = installerFileName(pending.file);
      // destroy(key) 同样会触发 onClose：按钮已提交过就别再按「×」提交一次「保留」
      let settled = false;
      const resolve = async (action: CleanupAction, remember: boolean): Promise<void> => {
        settled = true;
        try {
          const result = await resolvePendingInstaller(action, remember);
          notifier.destroy(key);
          if (action === 'delete') void (result.deleted ? message.success(t.deleted(name)) : message.warning(t.notDeleted(name)));
        } catch (error) {
          settled = false;
          void message.error(t.failed(errorText(error)));
        } finally {
          invalidate();
        }
      };
      notifier.open({
        key,
        duration: 0,
        icon: <CheckCircleOutlined style={{ color: STATUS_OK }} />,
        message: t.updated(pending.version),
        description: (
          <InstallerCleanupNoticeBody
            pending={pending}
            words={t}
            onKeep={(remember) => resolve('keep', remember)}
            onDelete={(remember) => resolve('delete', remember)}
          />
        ),
        onClose: () => {
          if (settled) return;
          // 用户点 ×：按「保留、不记住」处理（只清这一次的记录，偏好不变），失败也不打扰
          settled = true;
          resolvePendingInstaller('keep', false)
            .catch(() => undefined)
            .finally(invalidate);
        },
      });
    };

    const check = async (): Promise<void> => {
      try {
        const status = await fetchInstallerCleanup();
        if (disposed || status.pending === null) return;
        show(status.pending);
      } catch {
        // 查不到不打扰：pending 记录还在，下次启动再问
      }
    };

    const timer = window.setTimeout(() => void check(), FIRST_CHECK_DELAY_MS);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [desktop, queryClient]);

  return holder;
}
