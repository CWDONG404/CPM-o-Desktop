/**
 * 待办 / 定时任务两张表（任务页「待办」「定时」两个视角用；原旧任务中心 LegacyTasksPage 抽出，导出名不变）。
 *
 * 数据（curl 已核实契约，2026-08-31）：
 * - GET/POST/PUT/DELETE /api/v1/todos          Todo 真表
 * - GET/POST/DELETE /api/v1/cron + pause/resume 定时中心真表（expr/onceAt/intervalMs 三选一）；
 *   到点由任务模型在后台把 prompt 当作一个新的后台任务来做（来源 origin={kind:'cron', jobId}，不挂会话），
 *   最近一次发起的任务记在 lastTaskId，「上次触发」列据此给「看结果」入口
 */
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircleOutlined, ClockCircleOutlined, CloseCircleOutlined, DeleteOutlined, PlusOutlined, SyncOutlined } from '@ant-design/icons';
import { Button, Drawer, Form, Input, InputNumber, Popconfirm, Select, Space, Spin, Switch, Table, Tag, Typography, message } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { createCronJob, createTodo, deleteCronJob, deleteTodo, fetchCronJobs, fetchTodos, pauseCronJob, resumeCronJob, updateTodo } from '../api/admin';
import type { CronJobView, TodoItemView, TodoStatusView } from '../types/api';
import { SectionCard } from '../components/SectionCard';
import { LoadError } from '../components/LoadState';
import { FONT_UTILITY } from '../theme/tokens';
import { CRON_KIND_LABELS, CRON_KIND_ORDER, DEFAULT_CRON_KIND, cronScheduleDisplay, formatMonthDayTime, type CronScheduleKind } from '../utils/cronSchedule';

const mono = { fontFamily: FONT_UTILITY, fontSize: 12 } as const;
const LIST_REFRESH_MS = 10_000;

const formatTime = (ts: number): string => new Date(ts).toLocaleTimeString();

// ─── Todo（/api/v1/todos 真表增删改） ────────────────────────

/**
 * 待办说明：todos 表只有任务模型的 todo_upsert 工具（core brain/center-tools.ts）和这里的人工增删改会写，
 * 与后台任务台账（brain_tasks）是两张表——派出后台任务不会自动生成待办。
 */
const TODO_HINT = '任务模型用 todo_upsert 记下的清单，你也可以手动增删改；和后台任务不是同一张表';

const TODO_STATUS_META: Record<TodoStatusView, { label: string; tag: JSX.Element }> = {
  open: { label: '待办', tag: <Tag icon={<ClockCircleOutlined />}>待办</Tag> },
  doing: { label: '进行中', tag: <Tag color="processing" icon={<SyncOutlined spin />}>进行中</Tag> },
  done: { label: '已完成', tag: <Tag color="green" icon={<CheckCircleOutlined />}>已完成</Tag> },
  cancelled: { label: '已取消', tag: <Tag icon={<CloseCircleOutlined />}>已取消</Tag> },
};

export function TodoTable() {
  const queryClient = useQueryClient();
  const todosQuery = useQuery({ queryKey: ['todos'], queryFn: () => fetchTodos(), refetchInterval: LIST_REFRESH_MS, retry: false });
  const [title, setTitle] = useState('');

  const invalidate = (): void => void queryClient.invalidateQueries({ queryKey: ['todos'] });

  const createMutation = useMutation({
    mutationFn: () => createTodo({ title: title.trim() }),
    onSuccess: (todo) => {
      message.success(`已添加待办「${todo.title}」`);
      setTitle('');
      invalidate();
    },
    onError: (error) => message.error(`添加失败：${error instanceof Error ? error.message : String(error)}`),
  });

  const statusMutation = useMutation({
    mutationFn: ({ id, status }: { id: string; status: TodoStatusView }) => updateTodo(id, { status }),
    onSuccess: (todo) => {
      message.success(`已更新「${todo.title}」为${TODO_STATUS_META[todo.status].label}`);
      invalidate();
    },
    onError: (error) => message.error(`更新失败：${error instanceof Error ? error.message : String(error)}`),
  });

  const deleteMutation = useMutation({
    mutationFn: deleteTodo,
    onSuccess: () => {
      message.success('已删除待办');
      invalidate();
    },
    onError: (error) => message.error(`删除失败：${error instanceof Error ? error.message : String(error)}`),
  });

  if (todosQuery.isLoading) return <Spin style={{ display: 'block', margin: '48px auto' }} />;
  if (todosQuery.error) {
    return (
      <LoadError
        title="待办列表"
        hint="待办走 /api/v1/todos——接通 @cpmo/core todo 网关后这里出现真表。"
        error={todosQuery.error}
        onRetry={() => void todosQuery.refetch()}
      />
    );
  }

  const columns: ColumnsType<TodoItemView> = [
    { title: '待办', dataIndex: 'title', ellipsis: true },
    { title: '备注', dataIndex: 'detail', ellipsis: true, render: (detail: string) => (detail !== '' ? detail : <Typography.Text type="secondary">—</Typography.Text>) },
    {
      title: '状态',
      dataIndex: 'status',
      width: 130,
      render: (status: TodoStatusView, todo) => (
        <Select<TodoStatusView>
          size="small"
          value={status}
          style={{ width: 110 }}
          aria-label={`${todo.title} 状态`}
          onChange={(next) => statusMutation.mutate({ id: todo.id, status: next })}
          options={(Object.keys(TODO_STATUS_META) as TodoStatusView[]).map((value) => ({
            value,
            label: TODO_STATUS_META[value].label,
          }))}
        />
      ),
    },
    { title: '更新时间', dataIndex: 'updatedAt', width: 110, render: (ts: number) => <span style={mono}>{formatTime(ts)}</span> },
    {
      title: '',
      key: 'ops',
      width: 50,
      render: (_, todo) => (
        <Popconfirm title={`删除「${todo.title}」？`} okText="删除" okButtonProps={{ danger: true }} onConfirm={() => deleteMutation.mutate(todo.id)}>
          <Button size="small" type="text" danger icon={<DeleteOutlined />} aria-label={`删除待办 ${todo.title}`} />
        </Popconfirm>
      ),
    },
  ];

  return (
    <SectionCard title="待办" hint={TODO_HINT}>
      <Space.Compact style={{ width: '100%', maxWidth: 480, marginBottom: 12 }}>
        <Input
          placeholder="添加一条待办（回车提交）"
          value={title}
          maxLength={200}
          onChange={(event) => setTitle(event.target.value)}
          onPressEnter={() => {
            if (title.trim() !== '') createMutation.mutate();
          }}
        />
        <Button
          type="primary"
          icon={<PlusOutlined />}
          disabled={title.trim() === ''}
          loading={createMutation.isPending}
          onClick={() => createMutation.mutate()}
        >
          添加待办
        </Button>
      </Space.Compact>
      <Table<TodoItemView>
        rowKey="id"
        size="small"
        columns={columns}
        dataSource={todosQuery.data ?? []}
        pagination={{ pageSize: 20, hideOnSinglePage: true }}
        locale={{ emptyText: '还没有待办——上方添加一条，或让任务模型在任务里自己记' }}
      />
    </SectionCard>
  );
}

// ─── 定时任务（/api/v1/cron 真表 + 启停/删除/新建） ──────────

interface CronFormValues {
  kind: CronScheduleKind;
  expr?: string;
  intervalMinutes?: number;
  onceAt?: string;
  prompt: string;
}

function CronCreateDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [form] = Form.useForm<CronFormValues>();
  const queryClient = useQueryClient();
  const kind = Form.useWatch('kind', form) ?? DEFAULT_CRON_KIND;

  const createMutation = useMutation({
    mutationFn: (values: CronFormValues) =>
      createCronJob({
        prompt: values.prompt,
        ...(values.kind === 'expr' ? { expr: values.expr } : {}),
        ...(values.kind === 'intervalMs' ? { intervalMs: Math.round((values.intervalMinutes ?? 1) * 60_000) } : {}),
        ...(values.kind === 'onceAt' ? { onceAt: new Date(values.onceAt ?? '').getTime() } : {}),
      }),
    onSuccess: (job) => {
      message.success(`已创建定时任务 ${job.id}`);
      form.resetFields();
      onClose();
      void queryClient.invalidateQueries({ queryKey: ['cron'] });
    },
    onError: (error) => message.error(`创建失败：${error instanceof Error ? error.message : String(error)}`),
  });

  return (
    <Drawer title="新建定时任务" width={420} open={open} onClose={onClose} destroyOnClose>
      <Form<CronFormValues>
        form={form}
        layout="vertical"
        initialValues={{ kind: DEFAULT_CRON_KIND }}
        onFinish={(values) => createMutation.mutate(values)}
      >
        <Form.Item name="kind" label="触发方式" rules={[{ required: true }]}>
          <Select
            options={CRON_KIND_ORDER.map((value) => ({ value, label: CRON_KIND_LABELS[value] }))}
          />
        </Form.Item>
        {kind === 'expr' && (
          <Form.Item name="expr" label="cron 表达式（分 时 日 月 周）" rules={[{ required: true, message: '填 cron 表达式' }]}>
            <Input placeholder="0 8 * * *" style={mono} />
          </Form.Item>
        )}
        {kind === 'intervalMs' && (
          <Form.Item name="intervalMinutes" label="间隔（分钟）" rules={[{ required: true, message: '填间隔分钟数' }]}>
            <InputNumber min={1} max={7 * 24 * 60} style={{ width: '100%' }} />
          </Form.Item>
        )}
        {kind === 'onceAt' && (
          <Form.Item name="onceAt" label="触发时间" rules={[{ required: true, message: '选触发时间' }]}>
            <Input type="datetime-local" />
          </Form.Item>
        )}
        <Form.Item
          name="prompt"
          label="到点让任务模型做什么"
          extra="到点时任务模型把这段话当作一个新的后台任务来做，你不必在场。结果进「任务」页的「定时任务」一组；会话进行中做完的，对话页顶部会提醒（语音通道支持时还会口头说一句）；没有会话时，下次开始会话时在开始页提醒。上一次还没做完时，这一次跳过。"
          rules={[{ required: true, message: '写清任务提示词' }]}
        >
          <Input.TextArea rows={3} placeholder="汇总今天的日程变化，列出新增和取消的会议" maxLength={2000} />
        </Form.Item>
        <Button type="primary" htmlType="submit" block loading={createMutation.isPending}>
          创建定时任务
        </Button>
      </Form>
    </Drawer>
  );
}

export function CronTable() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const cronQuery = useQuery({ queryKey: ['cron'], queryFn: fetchCronJobs, refetchInterval: LIST_REFRESH_MS, retry: false });
  const [drawerOpen, setDrawerOpen] = useState(false);

  const invalidate = (): void => void queryClient.invalidateQueries({ queryKey: ['cron'] });

  const toggleMutation = useMutation({
    mutationFn: ({ id, next }: { id: string; next: boolean }) => (next ? resumeCronJob(id) : pauseCronJob(id)),
    onSuccess: (result) => {
      message.success(result.enabled ? `已恢复 ${result.id}` : `已暂停 ${result.id}`);
      invalidate();
    },
    onError: (error) => message.error(`启停失败：${error instanceof Error ? error.message : String(error)}`),
  });

  const deleteMutation = useMutation({
    mutationFn: deleteCronJob,
    onSuccess: (result) => {
      message.success(`已删除定时任务 ${result.id}`);
      invalidate();
    },
    onError: (error) => message.error(`删除失败：${error instanceof Error ? error.message : String(error)}`),
  });

  if (cronQuery.isLoading) return <Spin style={{ display: 'block', margin: '48px auto' }} />;
  if (cronQuery.error) {
    return (
      <LoadError
        title="定时任务"
        hint="定时任务走 /api/v1/cron——接通 @cpmo/core cron 网关后这里出现真表。"
        error={cronQuery.error}
        onRetry={() => void cronQuery.refetch()}
      />
    );
  }

  const columns: ColumnsType<CronJobView> = [
    { title: '任务提示词', dataIndex: 'prompt', ellipsis: true },
    {
      title: '触发',
      key: 'schedule',
      width: 180,
      render: (_, job) => {
        const schedule = cronScheduleDisplay(job);
        return schedule.raw ? <code style={mono}>{schedule.text}</code> : schedule.text;
      },
    },
    {
      title: '上次触发',
      dataIndex: 'lastRunAt',
      width: 200,
      render: (ts: number | null, job) => {
        const lastTaskId = job.lastTaskId;
        return (
          <Space size={8}>
            <span style={mono}>{ts === null ? '还没跑过' : formatMonthDayTime(ts)}</span>
            {lastTaskId !== undefined && lastTaskId !== '' && (
              <Typography.Link
                style={{ fontSize: 12, whiteSpace: 'nowrap' }}
                title={`查看定时任务 ${job.id} 最近一次发起的后台任务 ${lastTaskId}`}
                onClick={() => navigate(`/tasks/${encodeURIComponent(lastTaskId)}`)}
              >
                看结果
              </Typography.Link>
            )}
          </Space>
        );
      },
    },
    {
      title: '启停',
      key: 'enabled',
      width: 70,
      align: 'center',
      render: (_, job) => (
        <Switch
          size="small"
          checked={job.enabled}
          loading={toggleMutation.isPending && toggleMutation.variables?.id === job.id}
          aria-label={`定时任务 ${job.id} 启停开关`}
          onChange={(value) => toggleMutation.mutate({ id: job.id, next: value })}
        />
      ),
    },
    {
      title: '',
      key: 'ops',
      width: 50,
      render: (_, job) => (
        <Popconfirm
          title={`删除定时任务 ${job.id}？`}
          description="删除后到点不再触发，不可恢复。"
          okText="删除"
          okButtonProps={{ danger: true }}
          onConfirm={() => deleteMutation.mutate(job.id)}
        >
          <Button size="small" type="text" danger icon={<DeleteOutlined />} aria-label={`删除定时任务 ${job.id}`} />
        </Popconfirm>
      ),
    },
  ];

  return (
    <SectionCard
      title="定时任务"
      hint="到点由任务模型在后台执行提示词，结果进「任务」；暂停立即生效"
      actions={
        <Button type="primary" size="small" icon={<PlusOutlined />} onClick={() => setDrawerOpen(true)}>
          新建定时任务
        </Button>
      }
    >
      <Table<CronJobView>
        rowKey="id"
        size="small"
        columns={columns}
        dataSource={cronQuery.data ?? []}
        pagination={{ pageSize: 20, hideOnSinglePage: true }}
        locale={{ emptyText: '还没有定时任务——点右上「新建定时任务」，或在对话里让后台帮你定一个' }}
      />
      <CronCreateDrawer open={drawerOpen} onClose={() => setDrawerOpen(false)} />
    </SectionCard>
  );
}
