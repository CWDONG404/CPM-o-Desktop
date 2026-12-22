/**
 * coding 前台设置（左栏「设置」打开）：只放这套前台自己的设置——
 * ① Coding agent：启用哪些、默认用哪个、claude / codex 适配器预热（立即生效）；
 * ② 执行与会话（coding-agent.*）③ 审批（permission.tier）④ 语音（standalone 口播、点名保留）——表单，点「保存」只写改了的键。
 * 语音模型、任务模型等其余设置仍在管理界面（底部链接）。配置文件锁定的键只读。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { ReloadOutlined, SettingOutlined } from '@ant-design/icons';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Divider, Form, Input, InputNumber, Modal, Radio, Select, Spin, Switch, Tag, Tooltip, Typography, message } from 'antd';
import type { AgentCliStatus, ConfigNamespaceDescriptor } from '@cpmo/protocol';
import { fetchAgentProfiles, fetchConfigNamespace, updateConfigNamespace, warmupAgentAdapter } from '../../api/admin';
import { fetchCodingState } from '../../api/coding';
import { configQueryKey } from '../../hooks/useConfig';
import { useMessages } from '../../i18n/messages';
import { LOCALES, LOCALE_META, isLocalePreference, useLocaleStore } from '../../i18n/locale';
import { useCoding } from '../../store/coding';
import { openAdmin } from '../../adminLink';
import { BORDER_SUBTLE, STATUS_CRITICAL, STATUS_OK, STATUS_WARNING, TEXT_SECONDARY } from '../../theme/tokens';
import { AgentMark } from './AgentMark';
import { AgentPathEditor } from './AgentPathEditor';
import {
  SETTINGS_KEYS,
  adapterLine,
  binPathEditable,
  binPathOverride,
  anyWarmupRunning,
  changedValues,
  fieldOf,
  initialValues,
  withProfileBinPath,
  withProfileEnabled,
  codingTierOptions,
  type SettingsNamespace,
  type SettingsValues,
} from './codingSettings';

const AGENTS_KEY = ['agents'] as const;
const WARMUP_POLL_MS = 1_000;
const NAMESPACES = [...(Object.keys(SETTINGS_KEYS) as SettingsNamespace[]), 'agent-runner'] as const;
/** 改默认 agent 期间占用 busyAgent 的标记（不是档位名）。 */
const DEFAULT_BUSY = '__default__';
const TONE_COLOR = { ok: STATUS_OK, warn: STATUS_WARNING, error: STATUS_CRITICAL, busy: TEXT_SECONDARY } as const;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function CodingSettingsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const m = useMessages();
  const words = m.coding.settings;
  const localePreference = useLocaleStore((state) => state.preference);
  const setLocalePreference = useLocaleStore((state) => state.setPreference);
  const queryClient = useQueryClient();
  const setFront = useCoding((state) => state.setFront);
  const [form] = Form.useForm<SettingsValues>();
  const [saving, setSaving] = useState(false);
  const [busyAgent, setBusyAgent] = useState<string | null>(null);
  /** 正在改可执行文件路径的档位。 */
  const [editingPath, setEditingPath] = useState<string | null>(null);

  const configs = useQueries({
    queries: NAMESPACES.map((namespace) => ({ queryKey: configQueryKey(namespace), queryFn: () => fetchConfigNamespace(namespace), enabled: open })),
  });
  const descriptors = useMemo(() => {
    const out: Partial<Record<(typeof NAMESPACES)[number], ConfigNamespaceDescriptor>> = {};
    NAMESPACES.forEach((namespace, index) => {
      const data = configs[index]?.data;
      if (data !== undefined) out[namespace] = data;
    });
    return out;
    // configs 每次渲染都是新数组；按各自的 data 引用判断
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, configs.map((query) => query.data));
  const loading = configs.some((query) => query.isLoading);
  const loadFailed = configs.some((query) => query.isError);

  const agents = useQuery({
    queryKey: AGENTS_KEY,
    queryFn: fetchAgentProfiles,
    enabled: open,
    refetchInterval: (query) => (anyWarmupRunning(query.state.data?.profiles) ? WARMUP_POLL_MS : false),
  });
  const warmup = useMutation({ mutationFn: (name: string) => warmupAgentAdapter(name) });

  // 表单初值：配置读齐后按当前值填（每次打开重填，丢弃没保存的改动）
  const initial = useMemo(() => initialValues(descriptors), [descriptors]);
  const seeded = useRef(false);
  useEffect(() => {
    if (!open) {
      seeded.current = false;
      setEditingPath(null);
      return;
    }
    if (!seeded.current && !loading && !loadFailed) {
      form.setFieldsValue(initial as Parameters<typeof form.setFieldsValue>[0]);
      seeded.current = true;
    }
  }, [open, loading, loadFailed, initial, form]);

  // 预热从进行中变成完成 / 失败时提示一次
  const running = useRef(new Set<string>());
  useEffect(() => {
    for (const row of agents.data?.profiles ?? []) {
      const state = row.adapter?.warmup?.state;
      if (state === 'running') running.current.add(row.name);
      else if (running.current.has(row.name)) {
        running.current.delete(row.name);
        if (state === 'ok') void message.success(`${row.label}：${words.agents.warmupOk}`);
        else if (state === 'failed') void message.error(`${row.label}：${words.agents.warmupFailed}`);
      }
    }
  }, [agents.data, words]);

  const locked = (namespace: SettingsNamespace | 'agent-runner', key: string): boolean => fieldOf(descriptors[namespace], key)?.locked === true;

  const refreshAfterAgentChange = async (): Promise<void> => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: AGENTS_KEY }),
      queryClient.invalidateQueries({ queryKey: configQueryKey('agent-runner') }),
    ]);
    try {
      setFront(await fetchCodingState()); // 新建会话 / 工作区默认 agent 的下拉跟着变
    } catch {
      // 推送会补上
    }
  };

  const toggleAgent = async (agent: AgentCliStatus, on: boolean): Promise<void> => {
    setBusyAgent(agent.name);
    try {
      await updateConfigNamespace('agent-runner', { profiles: withProfileEnabled(fieldOf(descriptors['agent-runner'], 'profiles')?.value, agent.name, on) });
      void message.success(words.agents.toggled(agent.label, on));
      await refreshAfterAgentChange();
    } catch (error) {
      void message.error(words.saveFailed(errorText(error)));
    } finally {
      setBusyAgent(null);
    }
  };

  const makeDefault = async (agent: AgentCliStatus): Promise<void> => {
    if (!agent.enabled) {
      void message.warning(words.agents.defaultMustEnable);
      return;
    }
    setBusyAgent(DEFAULT_BUSY);
    try {
      await updateConfigNamespace('agent-runner', { defaultProfile: agent.name });
      void message.success(words.agents.defaultSet(agent.label));
      await refreshAfterAgentChange();
    } catch (error) {
      void message.error(words.saveFailed(errorText(error)));
    } finally {
      setBusyAgent(null);
    }
  };

  const savePath = async (agent: AgentCliStatus, binPath: string | undefined): Promise<void> => {
    setBusyAgent(agent.name);
    try {
      await updateConfigNamespace('agent-runner', { profiles: withProfileBinPath(fieldOf(descriptors['agent-runner'], 'profiles')?.value, agent.name, binPath) });
      await refreshAfterAgentChange();
      const fresh = (await agents.refetch()).data?.profiles.find((row) => row.name === agent.name);
      if (fresh !== undefined && !fresh.found) void message.warning(words.agents.path.stillMissing(agent.label, fresh.error ?? ''));
      else if (binPath === undefined) void message.success(words.agents.path.resetDone(agent.label));
      else void message.success(fresh !== undefined ? words.agents.path.found(agent.label, fresh.version ?? '') : words.agents.path.saved(agent.label));
      setEditingPath(null);
    } catch (error) {
      void message.error(words.saveFailed(errorText(error)));
    } finally {
      setBusyAgent(null);
    }
  };

  const startWarmup = async (agent: AgentCliStatus): Promise<void> => {
    try {
      await warmup.mutateAsync(agent.name);
      await queryClient.invalidateQueries({ queryKey: AGENTS_KEY });
    } catch (error) {
      void message.error(`${words.agents.warmupFailed}：${errorText(error)}`);
    }
  };

  const save = async (): Promise<void> => {
    const values = await form.validateFields();
    const changes = changedValues(initial, values, locked);
    const namespaces = Object.keys(changes) as SettingsNamespace[];
    if (namespaces.length === 0) {
      onClose();
      return;
    }
    setSaving(true);
    try {
      for (const namespace of namespaces) await updateConfigNamespace(namespace, changes[namespace]!);
      await Promise.all(namespaces.map((namespace) => queryClient.invalidateQueries({ queryKey: configQueryKey(namespace) })));
      void message.success(words.saved);
      onClose();
    } catch (error) {
      void message.error(words.saveFailed(errorText(error)));
    } finally {
      setSaving(false);
    }
  };

  /** 字段说明 + 配置文件锁定提示。 */
  const extra = (namespace: SettingsNamespace, key: string, help: string) =>
    locked(namespace, key) ? (
      <span>
        {help} <span style={{ color: STATUS_WARNING }}>· {words.fileLocked}</span>
      </span>
    ) : (
      help
    );

  const agentRows = agents.data?.profiles ?? [];
  const defaultLocked = locked('agent-runner', 'defaultProfile');
  const profilesLocked = locked('agent-runner', 'profiles');

  return (
    <Modal
      title={words.title}
      open={open}
      onCancel={onClose}
      width={720}
      destroyOnClose
      footer={
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Button type="link" icon={<SettingOutlined />} onClick={() => openAdmin('/settings')} style={{ paddingInline: 0, marginRight: 'auto' }}>
            {words.moreInAdmin}
          </Button>
          <Button autoInsertSpace={false} onClick={onClose}>{m.coding.workspaces.cancel}</Button>
          <Button type="primary" autoInsertSpace={false} loading={saving} disabled={loading || loadFailed} onClick={() => void save()}>
            {words.save}
          </Button>
        </div>
      }
    >
      <div className="cpm-coding-settings" style={{ maxHeight: '68vh', overflowY: 'auto', paddingRight: 4 }}>
        {/* ⓪ 语言：本机偏好（localStorage），即时生效、不走「保存」；会话提示词跟随界面语言（session.start.locale） */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <Typography.Title level={5} style={{ margin: 0 }}>
            {words.language.title}
          </Typography.Title>
          <Radio.Group
            size="small"
            optionType="button"
            value={localePreference}
            onChange={(event) => {
              const next: unknown = event.target.value;
              if (isLocalePreference(next)) setLocalePreference(next);
            }}
            options={[{ value: 'auto', label: words.language.auto }, ...LOCALES.map((locale) => ({ value: locale, label: LOCALE_META[locale].native }))]}
          />
        </div>
        <Typography.Paragraph type="secondary" style={{ fontSize: 12, margin: '4px 0 14px' }}>
          {words.language.hint}
        </Typography.Paragraph>

        {/* ① Coding agent */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Typography.Title level={5} style={{ margin: 0, flex: 1 }}>
            {words.agents.title}
          </Typography.Title>
          <Tooltip title={words.agents.refresh}>
            <Button size="small" type="text" icon={<ReloadOutlined />} loading={agents.isFetching && !anyWarmupRunning(agentRows)} onClick={() => void agents.refetch()} aria-label={words.agents.refresh} />
          </Tooltip>
        </div>
        <Typography.Paragraph type="secondary" style={{ fontSize: 12, margin: '4px 0 10px' }}>
          {words.agents.hint}
        </Typography.Paragraph>
        {agentRows.length > 0 && (
          <div className="cpm-coding-settings-default" style={{ display: 'flex', alignItems: 'center', gap: 10, margin: '0 0 10px', flexWrap: 'wrap' }}>
            <Typography.Text style={{ fontSize: 13 }}>{words.agents.defaultLabel}</Typography.Text>
            <Select
              size="small"
              style={{ minWidth: 200 }}
              value={agentRows.find((row) => row.isDefault)?.name}
              disabled={defaultLocked || busyAgent !== null}
              loading={busyAgent === DEFAULT_BUSY}
              onChange={(name: string) => {
                const target = agentRows.find((row) => row.name === name);
                if (target !== undefined) void makeDefault(target);
              }}
              options={agentRows.map((row) => ({ value: row.name, label: row.enabled ? row.label : `${row.label}（${words.agents.disabledSuffix}）`, disabled: !row.enabled }))}
              aria-label={words.agents.defaultLabel}
            />
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {defaultLocked ? words.fileLocked : words.agents.defaultHint}
            </Typography.Text>
          </div>
        )}
        {agents.isLoading ? (
          <Spin size="small" />
        ) : agents.isError ? (
          <Alert type="error" showIcon message={words.loadFailed} />
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {agentRows.map((agent) => {
              const adapter = adapterLine(agent, words.agents);
              const warming = agent.adapter?.warmup?.state === 'running' || (warmup.isPending && warmup.variables === agent.name);
              const override = binPathOverride(fieldOf(descriptors['agent-runner'], 'profiles')?.value, agent.name);
              const editable = binPathEditable(agent);
              return (
                <div key={agent.name} className="cpm-coding-settings-agent" style={{ padding: '8px 10px', border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <AgentMark profile={agent.name} label={agent.label} />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <Typography.Text strong>{agent.label}</Typography.Text>
                      {agent.isDefault && (
                        <Tag color="blue" style={{ margin: 0 }}>
                          {words.agents.isDefault}
                        </Tag>
                      )}
                      {agent.version !== undefined && <span style={{ fontSize: 11.5, color: TEXT_SECONDARY }}>{agent.version}</span>}
                    </div>
                    {!agent.found ? (
                      <Tooltip title={agent.installHint}>
                        <span style={{ fontSize: 12, color: STATUS_WARNING }}>
                          {words.agents.notFound}
                          {agent.error !== undefined ? `（${agent.error}）` : ''}
                        </span>
                      </Tooltip>
                    ) : adapter !== undefined ? (
                      <Tooltip title={agent.adapter?.warmup?.detail}>
                        <span style={{ fontSize: 12, color: TONE_COLOR[adapter.tone] }}>{adapter.text}</span>
                      </Tooltip>
                    ) : editable && agent.path !== undefined ? (
                      <span style={{ fontSize: 11.5, color: TEXT_SECONDARY, overflowWrap: 'anywhere' }}>
                        {words.agents.path.current(agent.path)}
                        {override !== undefined && (
                          <Tag style={{ margin: '0 0 0 6px', fontSize: 10.5, lineHeight: '16px' }}>{words.agents.path.custom}</Tag>
                        )}
                      </span>
                    ) : null}
                  </div>
                  {editable && editingPath !== agent.name && (
                    <Button size="small" type={agent.found ? 'text' : 'default'} autoInsertSpace={false} disabled={profilesLocked || busyAgent !== null} onClick={() => setEditingPath(agent.name)}>
                      {words.agents.path.edit}
                    </Button>
                  )}
                  {agent.viaNpx && agent.adapter !== undefined && (
                    <Button size="small" loading={warming} onClick={() => void startWarmup(agent)}>
                      {agent.adapter.cached ? words.agents.verify : words.agents.warmup}
                    </Button>
                  )}
                  <Tooltip title={profilesLocked ? words.fileLocked : words.agents.enabled}>
                    <Switch
                      size="small"
                      checked={agent.enabled}
                      loading={busyAgent === agent.name}
                      disabled={profilesLocked || (busyAgent !== null && busyAgent !== agent.name)}
                      onChange={(on) => void toggleAgent(agent, on)}
                      aria-label={`${agent.label} ${words.agents.enabled}`}
                    />
                  </Tooltip>
                </div>
                {editable && editingPath === agent.name && (
                  <AgentPathEditor
                    label={agent.label}
                    initial={override ?? agent.path ?? ''}
                    hasOverride={override !== undefined}
                    words={words.agents.path}
                    saving={busyAgent === agent.name}
                    onSave={(binPath) => void savePath(agent, binPath)}
                    onCancel={() => setEditingPath(null)}
                  />
                )}
                </div>
              );
            })}
          </div>
        )}

        {loadFailed ? (
          <Alert type="error" showIcon message={words.loadFailed} style={{ marginTop: 16 }} />
        ) : loading ? (
          <div style={{ padding: 16 }}>
            <Spin size="small" />
          </div>
        ) : (
          <Form form={form} layout="vertical" requiredMark={false} style={{ marginTop: 8 }}>
            {/* ② 执行与会话 */}
            <Divider orientation="left" plain style={{ margin: '18px 0 10px' }}>
              <Typography.Text strong>{words.run.title}</Typography.Text>
            </Divider>
            <Form.Item name={['coding-agent', 'enabled']} label={words.run.enabled} valuePropName="checked" extra={extra('coding-agent', 'enabled', words.run.enabledHelp)}>
              <Switch disabled={locked('coding-agent', 'enabled')} />
            </Form.Item>
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
              <Form.Item name={['coding-agent', 'sessionReuseMinutes']} label={words.run.reuse} extra={extra('coding-agent', 'sessionReuseMinutes', words.run.reuseHelp)} style={{ flex: '1 1 200px' }} rules={[{ required: true }]}>
                <InputNumber min={0} max={10_080} precision={0} style={{ width: '100%' }} disabled={locked('coding-agent', 'sessionReuseMinutes')} />
              </Form.Item>
              <Form.Item name={['coding-agent', 'summaryMaxChars']} label={words.run.summary} extra={extra('coding-agent', 'summaryMaxChars', words.run.summaryHelp)} style={{ flex: '1 1 200px' }} rules={[{ required: true }]}>
                <InputNumber min={20} max={300} precision={0} style={{ width: '100%' }} disabled={locked('coding-agent', 'summaryMaxChars')} />
              </Form.Item>
              <Form.Item name={['coding-agent', 'maxFollowUpRounds']} label={words.run.followUp} extra={extra('coding-agent', 'maxFollowUpRounds', words.run.followUpHelp)} style={{ flex: '1 1 200px' }} rules={[{ required: true }]}>
                <InputNumber min={0} max={10} precision={0} style={{ width: '100%' }} disabled={locked('coding-agent', 'maxFollowUpRounds')} />
              </Form.Item>
            </div>
            <Form.Item name={['coding-agent', 'worktreeRoot']} label={words.run.worktreeRoot} extra={extra('coding-agent', 'worktreeRoot', words.run.worktreeRootHelp)}>
              <Input placeholder={words.run.worktreeRootPlaceholder} disabled={locked('coding-agent', 'worktreeRoot')} />
            </Form.Item>
            <Form.Item name={['coding-agent', 'extraInstructions']} label={words.run.extra} extra={extra('coding-agent', 'extraInstructions', words.run.extraHelp)}>
              <Input.TextArea autoSize={{ minRows: 2, maxRows: 6 }} maxLength={4_000} disabled={locked('coding-agent', 'extraInstructions')} />
            </Form.Item>

            {/* ③ 审批 */}
            <Divider orientation="left" plain style={{ margin: '18px 0 10px' }}>
              <Typography.Text strong>{words.approval.title}</Typography.Text>
            </Divider>
            <Form.Item name={['coding-agent', 'permissionTier']} label={words.approval.tier} extra={extra('coding-agent', 'permissionTier', words.approval.tierHelp)}>
              <Radio.Group disabled={locked('coding-agent', 'permissionTier')} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {codingTierOptions(words.approval.tiers).map((tier) => (
                  <Radio key={tier.value} value={tier.value}>
                    {tier.label} <span style={{ color: TEXT_SECONDARY, fontSize: 12 }}>· {tier.detail}</span>
                  </Radio>
                ))}
              </Radio.Group>
            </Form.Item>
            <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: -8 }}>
              {words.approval.voiceNote}
            </Typography.Paragraph>

            {/* ④ 语音 */}
            <Divider orientation="left" plain style={{ margin: '18px 0 10px' }}>
              <Typography.Text strong>{words.voice.title}</Typography.Text>
            </Divider>
            <Form.Item name={['coding-agent', 'foregroundPromptEnabled']} label={words.voice.codingPrompt} valuePropName="checked" extra={extra('coding-agent', 'foregroundPromptEnabled', words.voice.codingPromptHelp)}>
              <Switch disabled={locked('coding-agent', 'foregroundPromptEnabled')} />
            </Form.Item>
            <Form.Item name={['coding-agent', 'delegateOnlyTools']} label={words.voice.delegateOnly} valuePropName="checked" extra={extra('coding-agent', 'delegateOnlyTools', words.voice.delegateOnlyHelp)}>
              <Switch disabled={locked('coding-agent', 'delegateOnlyTools')} />
            </Form.Item>
            <Form.Item name={['coding-agent', 'photoTool']} label={words.voice.photo} valuePropName="checked" extra={extra('coding-agent', 'photoTool', words.voice.photoHelp)}>
              <Switch disabled={locked('coding-agent', 'photoTool')} />
            </Form.Item>
            <Form.Item name={['coding-agent', 'sessionOpenerEnabled']} label={words.voice.opener} valuePropName="checked" extra={extra('coding-agent', 'sessionOpenerEnabled', words.voice.openerHelp)}>
              <Switch disabled={locked('coding-agent', 'sessionOpenerEnabled')} />
            </Form.Item>
            <Form.Item name={['o5-adapter', 'standaloneEnabled']} label={words.voice.standalone} valuePropName="checked" extra={extra('o5-adapter', 'standaloneEnabled', words.voice.standaloneHelp)}>
              <Switch disabled={locked('o5-adapter', 'standaloneEnabled')} />
            </Form.Item>
            <Form.Item name={['interaction', 'targetNamingContractEnabled']} label={words.voice.naming} valuePropName="checked" extra={extra('interaction', 'targetNamingContractEnabled', words.voice.namingHelp)}>
              <Switch disabled={locked('interaction', 'targetNamingContractEnabled')} />
            </Form.Item>
            <Form.Item name={['coding-agent', 'delegateAgentParam']} label={words.voice.agentParam} valuePropName="checked" extra={extra('coding-agent', 'delegateAgentParam', words.voice.agentParamHelp)}>
              <Switch disabled={locked('coding-agent', 'delegateAgentParam')} />
            </Form.Item>
          </Form>
        )}
      </div>
    </Modal>
  );
}
