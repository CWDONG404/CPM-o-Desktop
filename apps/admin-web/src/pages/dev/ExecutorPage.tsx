/**
 * 执行器页（§9.5）：executor_runs 审计列表 + 对进行中的运行提供 kill。
 *
 * 保持克制：单表 + 轮询刷新，复用监控页的 utility 字体 / Tag 语义。
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Popconfirm, Table, Tag, Tooltip, message } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import type { ExecRunRecord } from '../../types/api';
import { IdText } from '../../components/IdText';
import { fetchExecutorRuns, killExecutorRun } from '../../api/admin';
import { PageHeader } from '../../components/PageHeader';
import { SectionCard } from '../../components/SectionCard';
import { LoadError, PageLoading } from '../../components/LoadState';
import { FONT_UTILITY } from '../../theme/tokens';

const RUNS_LIMIT = 100;
const RUNS_REFRESH_MS = 3_000;

const mono = { fontFamily: FONT_UTILITY, fontSize: 12 } as const;

function statusTag(record: ExecRunRecord) {
  if (record.exitCode === 0) return <Tag color="green">成功</Tag>;
  if (record.exitCode === null) return <Tag color="orange">未正常退出</Tag>;
  return <Tag color="red">exit {record.exitCode}</Tag>;
}

export default function ExecutorPage() {
  const queryClient = useQueryClient();
  const runsQuery = useQuery({
    queryKey: ['executor', 'runs'],
    queryFn: () => fetchExecutorRuns(RUNS_LIMIT),
    refetchInterval: RUNS_REFRESH_MS,
  });
  const killMutation = useMutation({
    mutationFn: killExecutorRun,
    onSuccess: (result) => {
      message.success(`已终止 ${result.runId}`);
      void queryClient.invalidateQueries({ queryKey: ['executor', 'runs'] });
    },
    onError: (error) => {
      message.warning(String(error instanceof Error ? error.message : error));
    },
  });

  if (runsQuery.isLoading) return <PageLoading />;
  if (runsQuery.error) {
    return (
      <LoadError
        title="执行记录"
        hint="审计记录走 /api/v1/executor/runs——请确认 admin-server 已随 @cpmo/core（executor 插件）启动，稍后重试。"
        error={runsQuery.error}
        onRetry={() => void runsQuery.refetch()}
      />
    );
  }

  const columns: ColumnsType<ExecRunRecord> = [
    {
      title: '运行 ID',
      dataIndex: 'id',
      width: 130,
      render: (id: string) => <IdText value={id} head={12} />,
    },
    {
      title: '任务',
      dataIndex: 'taskId',
      width: 140,
      render: (taskId: string) => <IdText value={taskId} head={14} />,
    },
    {
      title: '驱动',
      dataIndex: 'driver',
      width: 90,
      render: (driver: string) => <Tag>{driver}</Tag>,
    },
    {
      title: '命令',
      dataIndex: 'cmd',
      ellipsis: true,
      render: (cmd: string, record: ExecRunRecord) => (
        <Tooltip
          title={
            record.outputHead !== '' ? (
              <div style={{ maxHeight: 360, overflow: 'auto' }}>
                <pre style={{ ...mono, whiteSpace: 'pre-wrap', margin: 0 }}>{record.outputHead}</pre>
              </div>
            ) : (
              '无输出'
            )
          }
        >
          <span style={mono}>{cmd}</span>
        </Tooltip>
      ),
    },
    {
      title: '工作区',
      dataIndex: 'cwd',
      width: 180,
      ellipsis: true,
      responsive: ['lg'],
      render: (cwd: string) => (
        <Tooltip title={cwd}>
          <span style={mono}>{cwd}</span>
        </Tooltip>
      ),
    },
    {
      title: '结果',
      key: 'status',
      width: 110,
      render: (_: unknown, record: ExecRunRecord) => statusTag(record),
    },
    {
      title: '耗时',
      dataIndex: 'durationMs',
      width: 90,
      render: (durationMs: number) => (
        <span style={mono}>{durationMs >= 10_000 ? `${(durationMs / 1000).toFixed(1)}s` : `${durationMs}ms`}</span>
      ),
    },
    {
      title: '时间',
      dataIndex: 'createdAt',
      width: 110,
      render: (createdAt: number) => <span style={mono}>{new Date(createdAt).toLocaleTimeString()}</span>,
    },
    {
      title: '操作',
      key: 'actions',
      width: 90,
      render: (_: unknown, record: ExecRunRecord) => (
        <Popconfirm
          title={`终止 ${record.id}？`}
          description="仅对进行中的运行有效；已结束的运行会提示 not running。"
          onConfirm={() => killMutation.mutate(record.id)}
        >
          <Button size="small" danger>
            终止
          </Button>
        </Popconfirm>
      ),
    },
  ];

  return (
    <div>
      <PageHeader title="执行器" description="命令执行与子智能体的落盘审计（内部表 executor_runs），进行中的运行可终止" />
      <SectionCard
        title="执行审计"
        hint={`最近 ${RUNS_LIMIT} 条 · ${RUNS_REFRESH_MS / 1000}s 轮询 · 悬停命令可看输出头部全文，悬停工作区可看完整路径`}
      >
        <Table<ExecRunRecord>
          rowKey="id"
          size="small"
          columns={columns}
          dataSource={runsQuery.data ?? []}
          pagination={{ pageSize: 20, hideOnSinglePage: true }}
          locale={{ emptyText: '还没有执行记录——任务模型触发 shell/agent 工具后这里会出现审计条目' }}
        />
      </SectionCard>
    </div>
  );
}
