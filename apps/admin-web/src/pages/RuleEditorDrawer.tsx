/**
 * 新建 / 编辑规则抽屉（pages/RulesPage；POST /api/v1/rules 新建、PUT /api/v1/rules/:id 编辑，zod ruleWriteSchema）。
 * 表单写 rule-gate 真正读取的键（utils/ruleParams）：定时从定时任务列表里选 jobId（不选 = 匹配全部定时任务），
 * 人脸从已注册人员里选 personId，事件写 topic，调工具写 name，后台任务写 request。
 * 编辑入口目前只给没绑定定时任务、规则闸不会触发的定时规则（规则表里的「不会触发 · 请重新选择定时任务」）。
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Drawer, Form, Input, InputNumber, Select, Switch, message } from 'antd';
import { createRule, fetchCronJobs, updateRule } from '../api/admin';
import type { Rule } from '../types/api';
import { cronScheduleDisplay } from '../utils/cronSchedule';
import {
  ACTION_LABELS,
  RULE_FORM_DEFAULTS,
  TRIGGER_LABELS,
  UNBOUND_SCHEDULE_TITLE,
  isUnboundSchedule,
  ruleFormValuesOf,
  unboundScheduleReason,
  ruleWriteBody,
  type ActionKind,
  type RuleFormValues,
  type TriggerKind,
} from '../utils/ruleParams';
import { PERSONS_QUERY_KEY, fetchFacePersons } from './RulePerception';

export const QUERY_KEY_RULES = ['rules'] as const;
const PROMPT_PREVIEW_CHARS = 24;

const ACTION_PARAM_META: Record<ActionKind, { label: string; placeholder: string }> = {
  speak: { label: '说话内容', placeholder: '你好，我在' },
  tool: { label: '工具名', placeholder: 'quick_time' },
  delegate: { label: '后台任务提示词', placeholder: '总结今天的日程变化' },
};

/** 触发参数控件（按触发类型换：关键词 / 事件手填，人脸 / 定时从现成列表里选）。 */
function TriggerParamField({ kind }: { kind: TriggerKind }) {
  const persons = useQuery({ queryKey: PERSONS_QUERY_KEY, queryFn: fetchFacePersons, retry: false, enabled: kind === 'face' });
  const cronJobs = useQuery({ queryKey: ['cron'], queryFn: fetchCronJobs, retry: false, enabled: kind === 'schedule' });
  if (kind === 'keyword') {
    return (
      <Form.Item
        name="triggerParam"
        label="关键词（唤醒词）"
        rules={[{ required: true, whitespace: true, message: '填关键词' }]}
        extra="听到这个唤醒词时触发；得是本页「设置 › 唤醒与人脸检测」里配置过的唤醒词"
      >
        <Input placeholder="小助手" />
      </Form.Item>
    );
  }
  if (kind === 'event') {
    return (
      <Form.Item name="triggerParam" label="事件 topic（总线消息主题）" rules={[{ required: true, whitespace: true, message: '填事件 topic' }]}>
        <Input placeholder="sub-agent.done" />
      </Form.Item>
    );
  }
  if (kind === 'face') {
    const empty = persons.data !== undefined && persons.data.length === 0;
    return (
      <Form.Item
        name="triggerParam"
        label="触发人（人脸库里已注册的人）"
        rules={[{ required: true, message: '选一个已注册的人' }]}
        extra={persons.error != null ? '人脸库接口未接入，暂时选不了人' : empty ? '还没有注册的人——先到「唤醒与人脸」页签注册' : undefined}
      >
        <Select
          placeholder="选择已注册的人"
          loading={persons.isLoading}
          options={(persons.data ?? []).map((person) => ({ value: person.personId, label: `${person.name}（${person.personId}）` }))}
        />
      </Form.Item>
    );
  }
  return (
    <Form.Item
      name="triggerParam"
      label="定时任务"
      extra={
        cronJobs.error != null
          ? '定时任务接口未接入，只能先按「全部定时任务」触发'
          : '不选 = 任何定时任务到点都触发。定时任务到点自己就会让任务模型执行它的提示词，这条规则是在此之上再加一个动作；定时任务在「任务 › 定时」里建'
      }
    >
      <Select
        allowClear
        placeholder="不选 = 匹配全部定时任务"
        loading={cronJobs.isLoading}
        options={(cronJobs.data ?? []).map((job) => ({
          value: job.id,
          label: `${cronScheduleDisplay(job).text} · ${job.prompt.slice(0, PROMPT_PREVIEW_CHARS)}${job.enabled ? '' : '（已暂停）'}`,
        }))}
      />
    </Form.Item>
  );
}

/**
 * 表单本体：只在抽屉打开时挂载（key = 编辑对象），每次打开都是新的表单实例——
 * 回填值不会被上一次没提交的输入盖掉（rc-field-form 的 initialValues 只合并进旧实例里没有的字段）。
 */
function RuleEditorForm({ editing, onDone }: { editing: Rule | null; onDone: () => void }) {
  const [form] = Form.useForm<RuleFormValues>();
  const queryClient = useQueryClient();
  const triggerKind = Form.useWatch('triggerKind', form) ?? (editing?.trigger.kind ?? RULE_FORM_DEFAULTS.triggerKind);
  const actionKind = Form.useWatch('actionKind', form) ?? (editing?.action.kind ?? RULE_FORM_DEFAULTS.actionKind);
  const unbound = editing !== null && isUnboundSchedule(editing.trigger);

  const saveMutation = useMutation({
    mutationFn: (values: RuleFormValues) =>
      editing !== null ? updateRule(editing.id, ruleWriteBody(values, editing)) : createRule(ruleWriteBody(values)),
    onSuccess: (rule) => {
      message.success(editing !== null ? `已保存规则 ${rule.id}` : `已创建规则 ${rule.id}`);
      onDone();
      void queryClient.invalidateQueries({ queryKey: QUERY_KEY_RULES });
    },
    onError: (error) => message.error(`${editing !== null ? '保存' : '创建'}失败：${error instanceof Error ? error.message : String(error)}`),
  });

  return (
    <Form<RuleFormValues>
      form={form}
      layout="vertical"
      initialValues={editing !== null ? ruleFormValuesOf(editing) : RULE_FORM_DEFAULTS}
      onValuesChange={(changed: Partial<RuleFormValues>) => {
        // 换了触发类型：上一种类型的参数（人 / 定时任务 / 词）对新类型没意义，清掉
        if (changed.triggerKind !== undefined) form.setFieldValue('triggerParam', undefined);
      }}
      onFinish={(values) => saveMutation.mutate(values)}
    >
      {unbound && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 16 }}
          message={UNBOUND_SCHEDULE_TITLE}
          description={`${unboundScheduleReason(editing.trigger)}选一个对应的定时任务后保存，它才会在那个定时任务到点时触发。`}
        />
      )}
      <Form.Item name="triggerKind" label="触发类型" rules={[{ required: true }]}>
        <Select options={(Object.entries(TRIGGER_LABELS) as Array<[TriggerKind, string]>).map(([value, label]) => ({ value, label }))} />
      </Form.Item>
      <TriggerParamField kind={triggerKind} />
      <Form.Item name="actionKind" label="动作" rules={[{ required: true }]}>
        <Select options={(Object.entries(ACTION_LABELS) as Array<[ActionKind, string]>).map(([value, label]) => ({ value, label }))} />
      </Form.Item>
      <Form.Item
        name="actionParam"
        label={ACTION_PARAM_META[actionKind].label}
        rules={[{ required: true, whitespace: true, message: `填${ACTION_PARAM_META[actionKind].label}` }]}
      >
        <Input placeholder={ACTION_PARAM_META[actionKind].placeholder} />
      </Form.Item>
      <Form.Item name="priority" label="优先级（数字越小越先判）" rules={[{ required: true }]}>
        <InputNumber min={0} max={9} style={{ width: '100%' }} />
      </Form.Item>
      <Form.Item name="cooldownSec" label="冷却（秒）" rules={[{ required: true }]}>
        <InputNumber min={0} max={86_400} style={{ width: '100%' }} />
      </Form.Item>
      <Form.Item name="enabled" label={editing !== null ? '启用' : '创建后立即启用'} valuePropName="checked">
        <Switch />
      </Form.Item>
      <Button type="primary" htmlType="submit" block loading={saveMutation.isPending}>
        {editing !== null ? '保存规则' : '创建规则'}
      </Button>
    </Form>
  );
}

/** editing=null 新建；传一条规则 = 编辑它（PUT 全量体，source 与表单不管的参数键沿用原规则）。 */
export function RuleEditorDrawer({ open, editing, onClose }: { open: boolean; editing: Rule | null; onClose: () => void }) {
  return (
    <Drawer title={editing !== null ? `编辑规则 ${editing.id}` : '新建规则'} width={420} open={open} onClose={onClose} destroyOnClose>
      {open && <RuleEditorForm key={editing?.id ?? 'new'} editing={editing} onDone={onClose} />}
    </Drawer>
  );
}
