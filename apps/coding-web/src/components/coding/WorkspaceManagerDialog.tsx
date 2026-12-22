/**
 * 管理工作区：列表（名称 / 路径 / git·文件夹 / 隔离方式 / 当前）+ 设为当前 / 编辑 / 删除；下方表单添加或编辑
 * （绝对路径只在添加时填；worktree 隔离只给 git 仓库）。变更后服务端推 coding.event{workspaces}，这里也按回包立即刷新。
 */
import { useEffect, useState } from 'react';
import { DeleteOutlined, EditOutlined, FolderOpenOutlined, PlusOutlined } from '@ant-design/icons';
import { Button, Empty, Form, Input, Modal, Popconfirm, Radio, Select, Space, Tag, Typography, message } from 'antd';
import type { CodingWorkspace, CodingWorkspaceCreate, CodingWorkspaceUpdate } from '@cpmo/protocol';
import { createCodingWorkspace, deleteCodingWorkspace, fetchCodingState, initCodingWorkspaceGit, setCurrentCodingWorkspace, updateCodingWorkspace } from '../../api/coding';
import { useMessages } from '../../i18n/messages';
import { useCoding } from '../../store/coding';
import { codingTierOptions } from './codingSettings';
import { BORDER_SUBTLE, FONT_UTILITY, STATUS_WARNING, TEXT_SECONDARY } from '../../theme/tokens';
import { FolderPicker } from './FolderPicker';
import { chooseFolder } from './nativeFolder';

const FOLLOW = '__follow__';
type Tier = NonNullable<CodingWorkspace['permissionTier']>;

interface Values {
  path: string;
  name: string;
  aliases: string[];
  defaultProfile: string;
  isolation: 'direct' | 'worktree';
  permissionTier: string;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function WorkspaceManagerDialog() {
  const m = useMessages();
  const words = m.coding.workspaces;
  const newWords = m.coding.newSession;
  const open = useCoding((state) => state.workspacesOpen);
  const setOpen = useCoding((state) => state.setWorkspacesOpen);
  const front = useCoding((state) => state.front);
  const setFront = useCoding((state) => state.setFront);
  const [form] = Form.useForm<Values>();
  /** null = 表单收起；'new' = 添加；其余 = 编辑的工作区 id。 */
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** 添加时展开目录浏览（选完收起，可再点「浏览…」）。 */
  const [picking, setPicking] = useState(false);
  const [waitingNative, setWaitingNative] = useState(false);
  const [initing, setIniting] = useState(false);
  const workspaces = front?.workspaces ?? [];
  const target = editing !== null && editing !== 'new' ? workspaces.find((workspace) => workspace.id === editing) : undefined;

  useEffect(() => {
    if (!open) {
      setEditing(null);
      setPicking(false);
    }
  }, [open]);

  /** 「浏览…」：先弹系统的选择文件夹对话框，用不了再展开页面里的目录浏览。 */
  const browse = async (): Promise<void> => {
    if (picking) return setPicking(false);
    if (waitingNative) return;
    setWaitingNative(true);
    try {
      const current = (form.getFieldValue('path') as string | undefined)?.trim();
      const choice = await chooseFolder(newWords.pickPrompt, current !== undefined && current.startsWith('/') ? current : undefined);
      if (choice.kind === 'picked') {
        form.setFieldsValue({ path: choice.path });
        void form.validateFields(['path']).catch(() => undefined);
      } else if (choice.kind === 'busy') void message.info(newWords.pickBusy);
      else if (choice.kind === 'unavailable') setPicking(true);
    } finally {
      setWaitingNative(false);
    }
  };

  const refresh = async (): Promise<void> => {
    try {
      setFront(await fetchCodingState());
    } catch {
      // 推送会补上
    }
  };

  const startEdit = (workspace: CodingWorkspace | null): void => {
    setEditing(workspace === null ? 'new' : workspace.id);
    setPicking(false);
    form.setFieldsValue({
      path: workspace?.path ?? '',
      name: workspace?.name ?? '',
      aliases: workspace?.aliases ?? [],
      defaultProfile: workspace?.defaultProfile ?? FOLLOW,
      isolation: workspace?.isolation ?? 'direct',
      permissionTier: workspace?.permissionTier ?? FOLLOW,
    });
  };

  const save = async (): Promise<void> => {
    const values = await form.validateFields();
    setBusy(true);
    try {
      const name = values.name.trim();
      if (target === undefined) {
        const input: CodingWorkspaceCreate = {
          path: values.path.trim(),
          ...(name !== '' ? { name } : {}),
          ...(values.aliases.length > 0 ? { aliases: values.aliases } : {}),
          ...(values.defaultProfile !== FOLLOW ? { defaultProfile: values.defaultProfile } : {}),
          isolation: values.isolation,
          ...(values.permissionTier !== FOLLOW ? { permissionTier: values.permissionTier as Tier } : {}),
        };
        await createCodingWorkspace(input);
      } else {
        const patch: CodingWorkspaceUpdate = {
          ...(name !== '' ? { name } : {}),
          aliases: values.aliases,
          defaultProfile: values.defaultProfile === FOLLOW ? null : values.defaultProfile,
          isolation: values.isolation,
          permissionTier: values.permissionTier === FOLLOW ? null : (values.permissionTier as Tier),
        };
        await updateCodingWorkspace(target.id, patch);
      }
      void message.success(words.saved);
      setEditing(null);
      await refresh();
    } catch (error) {
      void message.error(words.failed(errorText(error)));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (workspace: CodingWorkspace): Promise<void> => {
    try {
      await deleteCodingWorkspace(workspace.id);
      void message.success(words.deleted);
      if (editing === workspace.id) setEditing(null);
      await refresh();
    } catch (error) {
      void message.error(words.failed(errorText(error)));
    }
  };

  const makeCurrent = async (workspace: CodingWorkspace): Promise<void> => {
    try {
      setFront(await setCurrentCodingWorkspace(workspace.id));
    } catch (error) {
      void message.error(words.failed(errorText(error)));
    }
  };

  const worktreeAllowed = target === undefined || target.kind === 'git';

  /** 普通文件夹 → git 仓库，并切到 worktree 隔离（表单里的隔离方式跟着改）。 */
  const initGit = async (workspace: CodingWorkspace): Promise<void> => {
    setIniting(true);
    try {
      await initCodingWorkspaceGit(workspace.id, true);
      form.setFieldsValue({ isolation: 'worktree' });
      void message.success(words.gitInitOk);
      await refresh();
    } catch (error) {
      void message.error(words.failed(errorText(error)));
    } finally {
      setIniting(false);
    }
  };

  return (
    <Modal title={words.title} open={open} onCancel={() => setOpen(false)} footer={null} width={640} destroyOnClose>
      <div className="cpm-coding-workspaces" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {workspaces.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={words.empty} />
        ) : (
          workspaces.map((workspace) => {
            const current = workspace.id === front?.currentWorkspaceId;
            return (
              <div key={workspace.id} className="cpm-coding-workspace-row" style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px', border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 10 }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <Typography.Text strong>{workspace.name}</Typography.Text>
                    <Tag style={{ margin: 0 }}>{workspace.kind === 'git' ? words.kindGit : words.kindFolder}</Tag>
                    <Tag style={{ margin: 0 }}>{workspace.isolation === 'worktree' ? 'worktree' : 'direct'}</Tag>
                    {current && <Tag color="blue" style={{ margin: 0 }}>{words.current}</Tag>}
                    {workspace.missing === true && <span style={{ color: STATUS_WARNING, fontSize: 12 }}>{words.missing}</span>}
                  </div>
                  <div style={{ fontFamily: FONT_UTILITY, fontSize: 11.5, color: TEXT_SECONDARY, overflowWrap: 'anywhere' }}>{workspace.path}</div>
                  {workspace.aliases.length > 0 && <div style={{ fontSize: 11.5, color: TEXT_SECONDARY }}>{workspace.aliases.join(' · ')}</div>}
                </div>
                <Space size={2}>
                  {!current && (
                    <Button size="small" type="text" onClick={() => void makeCurrent(workspace)}>
                      {words.setCurrent}
                    </Button>
                  )}
                  <Button size="small" type="text" aria-label={words.edit} icon={<EditOutlined />} onClick={() => startEdit(workspace)} />
                  <Popconfirm title={words.deleteConfirm(workspace.name)} onConfirm={() => void remove(workspace)} okButtonProps={{ danger: true }}>
                    <Button size="small" type="text" danger aria-label={words.delete} icon={<DeleteOutlined />} />
                  </Popconfirm>
                </Space>
              </div>
            );
          })
        )}
        {editing === null ? (
          <Button icon={<PlusOutlined />} onClick={() => startEdit(null)} style={{ alignSelf: 'flex-start', marginTop: 4 }}>
            {words.add}
          </Button>
        ) : (
          <Form form={form} layout="vertical" requiredMark={false} style={{ marginTop: 8, paddingTop: 12, borderTop: `1px solid ${BORDER_SUBTLE}` }}>
            <Form.Item name="path" label={words.path} extra={target === undefined ? words.pathHelp : undefined} rules={[{ required: true, whitespace: true, message: words.pathRequired }]}>
              <Input
                placeholder={words.pathPlaceholder}
                disabled={target !== undefined}
                style={{ fontFamily: FONT_UTILITY }}
                addonAfter={
                  target === undefined ? (
                    <Button type="text" size="small" icon={<FolderOpenOutlined />} loading={waitingNative} onClick={() => void browse()} style={{ height: 22 }}>
                      {words.browse}
                    </Button>
                  ) : undefined
                }
              />
            </Form.Item>
            {target === undefined && picking && (
              <div style={{ marginTop: -12, marginBottom: 16 }}>
                <FolderPicker
                  start={form.getFieldValue('path') as string | undefined}
                  onChoose={(dir) => {
                    form.setFieldsValue({ path: dir });
                    void form.validateFields(['path']).catch(() => undefined);
                    setPicking(false);
                  }}
                />
              </div>
            )}
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
              <Form.Item name="name" label={words.name} style={{ flex: '1 1 180px' }}>
                <Input placeholder={words.namePlaceholder} maxLength={60} />
              </Form.Item>
              <Form.Item name="aliases" label={words.aliases} style={{ flex: '2 1 240px' }}>
                <Select mode="tags" open={false} placeholder={words.aliasesPlaceholder} tokenSeparators={[',', '，']} />
              </Form.Item>
            </div>
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
              <Form.Item name="defaultProfile" label={words.defaultAgent} style={{ flex: '1 1 180px' }}>
                <Select options={[{ value: FOLLOW, label: words.followDefault }, ...(front?.profiles ?? []).map((profile) => ({ value: profile.name, label: profile.label }))]} />
              </Form.Item>
              <Form.Item name="permissionTier" label={words.permissionTier} style={{ flex: '1 1 180px' }}>
                <Select options={[{ value: FOLLOW, label: words.tierFollowGlobal }, ...codingTierOptions(m.coding.settings.approval.tiers).map((tier) => ({ value: tier.value, label: m.common.permissionTiers.tierSuffix(tier.label), title: tier.detail }))]} />
              </Form.Item>
            </div>
            <Form.Item name="isolation" label={words.isolation}>
              <Radio.Group style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <Radio value="direct">
                  {words.isolationDirect} <span style={{ color: TEXT_SECONDARY, fontSize: 12 }}>· {words.isolationDirectHint}</span>
                </Radio>
                <Radio value="worktree" disabled={!worktreeAllowed}>
                  {words.isolationWorktree} <span style={{ color: TEXT_SECONDARY, fontSize: 12 }}>· {words.isolationWorktreeHint}</span>
                </Radio>
              </Radio.Group>
            </Form.Item>
            {target !== undefined && target.kind !== 'git' && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginTop: -12, marginBottom: 16 }}>
                <span style={{ color: TEXT_SECONDARY, fontSize: 12, flex: '1 1 260px' }}>{words.gitInitHint}</span>
                <Popconfirm
                  title={words.gitInitConfirmTitle}
                  description={<div style={{ maxWidth: 320 }}>{words.gitInitConfirm}</div>}
                  onConfirm={() => void initGit(target)}
                >
                  <Button size="small" loading={initing}>
                    {words.gitInit}
                  </Button>
                </Popconfirm>
              </div>
            )}
            <Space>
              <Button type="primary" loading={busy} onClick={() => void save()}>
                {words.save}
              </Button>
              <Button onClick={() => setEditing(null)}>{words.cancel}</Button>
            </Space>
          </Form>
        )}
      </div>
    </Modal>
  );
}
