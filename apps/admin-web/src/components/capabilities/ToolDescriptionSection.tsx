/**
 * 工具详情抽屉 ·「它做什么」：模型看到的完整工具提示词 + 「编辑工具提示词」（TextArea + 保存覆盖 + 恢复代码默认）。
 * 写入复用 PUT /tools/:name/description（updateToolDescription；恢复默认传 ''）；覆盖按工具名生效——前后台同名工具共用一条。
 * tools.descriptionOverrides 由配置文件提供时编辑入口置灰，tooltip 用 fileLockHint。
 * 只读态按当前语言走 i18n/tools 覆盖层显示译文（显示用，附一句说明），**编辑与保存始终对着服务端原文**；
 * 原文被覆盖过就对不上覆盖层、自然显示用户自己那份。
 */
import { EditOutlined } from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Input, Space, Tag, Tooltip, Typography, message } from 'antd';
import { useState } from 'react';
import { fetchToolDescription, updateToolDescription } from '../../api/admin';
import { useMessages } from '../../i18n/messages';
import { useToolDescription } from '../../i18n/tools';
import { errorText } from './useCapabilityData';

/** 工具提示词上限（与服务端 descriptionOverrides 校验一致）。 */
export const DESCRIPTION_MAX_LENGTH = 4_000;

export interface ToolDescriptionSectionProps {
  name: string;
  description: string;
  /** 前后台都有同名工具（覆盖两边都生效，提示一句）。 */
  shared: boolean;
  /** 配置文件锁定提示（undefined = 可写）。 */
  lockHint?: string;
}

export function ToolDescriptionSection({ name, description, shared, lockHint }: ToolDescriptionSectionProps) {
  const m = useMessages();
  const t = m.capabilities;
  const shown = useToolDescription(name, description);
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<string | undefined>(undefined);
  const override = useQuery({ queryKey: ['tools', 'description', name], queryFn: () => fetchToolDescription(name), retry: false });
  const mutation = useMutation({
    mutationFn: (next: string) => updateToolDescription(name, next),
    onSuccess: (entry) => {
      void message.success(entry.descriptionOverride === '' ? t.toast.descriptionReset(name) : t.toast.descriptionSaved(name));
      setDraft(undefined);
      void queryClient.invalidateQueries({ queryKey: ['tools'] });
    },
    onError: (error) => void message.error(t.toast.saveFailed(errorText(error))),
  });
  const overridden = override.data !== undefined && override.data.descriptionOverride !== '';
  const editing = draft !== undefined;

  return (
    <section className="cap-drawer-section" data-section="what">
      <div className="cap-drawer-head">
        <span className="cap-drawer-title">{t.drawer.what}</span>
        {overridden && <Tag color="blue">{t.drawer.overridden}</Tag>}
        {!editing && (
          <Tooltip title={lockHint ?? t.drawer.edit}>
            <Button size="small" type="text" icon={<EditOutlined />} aria-label={t.drawer.edit} disabled={lockHint !== undefined} onClick={() => setDraft(description)}>
              {t.drawer.edit}
            </Button>
          </Tooltip>
        )}
      </div>
      {editing ? (
        <>
          <Input.TextArea rows={8} maxLength={DESCRIPTION_MAX_LENGTH} showCount value={draft} aria-label={t.drawer.edit} onChange={(event) => setDraft(event.target.value)} />
          <Space style={{ marginTop: 28 }} wrap>
            <Button type="primary" size="small" loading={mutation.isPending && mutation.variables !== ''} onClick={() => mutation.mutate(draft ?? '')}>
              {t.drawer.save}
            </Button>
            <Button size="small" loading={mutation.isPending && mutation.variables === ''} onClick={() => mutation.mutate('')}>
              {t.drawer.reset}
            </Button>
            <Button size="small" type="text" onClick={() => setDraft(undefined)}>
              {t.drawer.cancel}
            </Button>
          </Space>
        </>
      ) : (
        <>
          <Typography.Paragraph className="cap-drawer-text" data-role="description">
            {shown}
          </Typography.Paragraph>
          {shown !== description && (
            <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block' }} data-role="translated-note">
              {t.drawer.translatedNote}
            </Typography.Text>
          )}
        </>
      )}
      {shared && (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {t.drawer.sharedOverride}
        </Typography.Text>
      )}
    </section>
  );
}
