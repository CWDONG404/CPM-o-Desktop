/**
 * 新建会话（界面直接开，不经 MiniCPM-o 5.5）：只定工作区（已登记的 / 临时目录 / 现选一个文件夹）和 agent，
 * POST /coding/sessions（不带 message）开一个空会话：左栏选中它（右侧不自动展开），点语音球说第一句话就交给它。
 * 「选择文件夹…」弹系统原生的选择文件夹对话框（nativeFolder.ts），选中的登记成工作区（已登记过的直接选中）；
 * 原生对话框用不了时退回页面里的目录浏览（FolderPicker）。
 */
import { useEffect, useState } from 'react';
import { FolderOpenOutlined } from '@ant-design/icons';
import { Button, Divider, Form, Modal, Select, message } from 'antd';
import { useNavigate } from 'react-router-dom';
import { createCodingSession, createCodingWorkspace, fetchCodingState } from '../../api/coding';
import { useMessages } from '../../i18n/messages';
import { useCoding } from '../../store/coding';
import { FolderPicker } from './FolderPicker';
import { chooseFolder } from './nativeFolder';

/** 选择器里的「临时目录」（不在任何工作区里）。 */
const SCRATCH = '__scratch__';
const DEFAULT_AGENT = '__default__';

interface Values {
  workspaceId: string;
  profile: string;
}

const samePath = (a: string, b: string): boolean => a.replace(/[\\/]+$/, '') === b.replace(/[\\/]+$/, '');

export function NewCodingSessionDialog() {
  const words = useMessages().coding.newSession;
  const navigate = useNavigate();
  const open = useCoding((state) => state.newSessionOpen);
  const presetWorkspaceId = useCoding((state) => state.newSessionWorkspaceId);
  const setOpen = useCoding((state) => state.setNewSessionOpen);
  const front = useCoding((state) => state.front);
  const setFront = useCoding((state) => state.setFront);
  const selectSession = useCoding((state) => state.selectSession);
  const [form] = Form.useForm<Values>();
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [registering, setRegistering] = useState(false);
  const [waitingNative, setWaitingNative] = useState(false);
  const workspaces = front?.workspaces ?? [];
  const defaultProfile = front?.profiles.find((profile) => profile.isDefault);

  useEffect(() => {
    if (!open) return;
    const usable = (id: string | undefined): string | undefined => (id !== undefined && workspaces.some((item) => item.id === id && item.missing !== true) ? id : undefined);
    const initial = usable(presetWorkspaceId) ?? usable(front?.currentWorkspaceId) ?? workspaces.find((item) => item.missing !== true)?.id ?? SCRATCH;
    form.setFieldsValue({ workspaceId: initial, profile: DEFAULT_AGENT });
    setPicking(false);
    // 只在打开时定初值；之后工作区列表变化（比如刚登记了一个）不要冲掉用户的选择
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  /** 选了一个文件夹：登记过的直接选中，没登记过的先登记成工作区。 */
  const useFolder = async (dir: string): Promise<void> => {
    const existing = workspaces.find((item) => samePath(item.path, dir));
    if (existing !== undefined) {
      form.setFieldsValue({ workspaceId: existing.id });
      setPicking(false);
      return;
    }
    setRegistering(true);
    try {
      const { workspace } = await createCodingWorkspace({ path: dir });
      setFront(await fetchCodingState());
      form.setFieldsValue({ workspaceId: workspace.id });
      setPicking(false);
      void message.success(words.registered(workspace.name));
    } catch (error) {
      void message.error(words.registerFailed(error instanceof Error ? error.message : String(error)));
    } finally {
      setRegistering(false);
    }
  };

  /** 「选择文件夹…」：先弹系统对话框，用不了再展开页面里的目录浏览。 */
  const pickFolder = async (): Promise<void> => {
    if (waitingNative) return;
    setWaitingNative(true);
    try {
      const choice = await chooseFolder(words.pickPrompt);
      if (choice.kind === 'picked') await useFolder(choice.path);
      else if (choice.kind === 'busy') void message.info(words.pickBusy);
      else if (choice.kind === 'unavailable') setPicking(true);
    } finally {
      setWaitingNative(false);
    }
  };

  const submit = async (): Promise<void> => {
    const values = await form.validateFields();
    setBusy(true);
    try {
      const created = await createCodingSession({
        ...(values.workspaceId !== SCRATCH ? { workspaceId: values.workspaceId } : {}),
        ...(values.profile !== DEFAULT_AGENT ? { profile: values.profile } : {}),
      });
      const sessionId = created.sessionId;
      if (sessionId === undefined) throw new Error(words.noSession);
      void message.success(words.created);
      setOpen(false);
      // 不展开右侧：只选中（另一个会话的抽屉开着就收起，免得看着像在那个会话里）
      void navigate('/');
      selectSession(sessionId);
    } catch (error) {
      void message.error(words.failed(error instanceof Error ? error.message : String(error)));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={words.title} open={open} onCancel={() => setOpen(false)} onOk={() => void submit()} okText={words.submit} confirmLoading={busy} okButtonProps={{ disabled: registering }} destroyOnClose width={560}>
      <Form form={form} layout="vertical" requiredMark={false} initialValues={{ workspaceId: SCRATCH, profile: DEFAULT_AGENT }}>
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
          <Form.Item name="workspaceId" label={words.workspace} style={{ flex: '1 1 240px', marginBottom: 12 }}>
            <Select
              loading={registering}
              options={[
                ...workspaces.map((workspace) => ({
                  value: workspace.id,
                  label: workspace.missing === true ? `${workspace.name}（${words.missing}）` : workspace.name,
                  title: workspace.path,
                  disabled: workspace.missing === true,
                })),
                { value: SCRATCH, label: words.scratch },
              ]}
              dropdownRender={(menu) => (
                <>
                  {menu}
                  <Divider style={{ margin: '4px 0' }} />
                  <Button
                    type="text"
                    block
                    icon={<FolderOpenOutlined />}
                    style={{ textAlign: 'left', justifyContent: 'flex-start', display: 'flex', alignItems: 'center' }}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => void pickFolder()}
                  >
                    {words.pickFolder}
                  </Button>
                </>
              )}
            />
          </Form.Item>
          <Form.Item name="profile" label={words.agent} style={{ flex: '1 1 180px', marginBottom: 12 }}>
            <Select
              options={[
                { value: DEFAULT_AGENT, label: defaultProfile !== undefined ? words.defaultAgent(defaultProfile.label) : words.followWorkspace },
                ...(front?.profiles ?? []).map((profile) => ({ value: profile.name, label: profile.label })),
              ]}
            />
          </Form.Item>
        </div>
        {picking ? (
          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
              <span style={{ fontSize: 13 }}>{words.pickFolderHint}</span>
              {workspaces.length > 0 && (
                <Button type="link" size="small" onClick={() => setPicking(false)}>
                  {words.cancelPick}
                </Button>
              )}
            </div>
            <FolderPicker onChoose={(dir) => void useFolder(dir)} />
          </div>
        ) : (
          <Button type="link" size="small" icon={<FolderOpenOutlined />} loading={waitingNative} style={{ padding: 0, marginTop: -6 }} onClick={() => void pickFolder()}>
            {waitingNative ? words.pickWaiting : words.pickFolder}
          </Button>
        )}
      </Form>
    </Modal>
  );
}
