/**
 * 子智能体运行抽屉（任务详情页「子智能体」区块行点开）：GET /agent-runner/runs/:id 的 AgentRunDetail——
 * 状态 / 用时 / 档位与模式 / 权限策略 / 委派回合 / 工作目录 / CLI 会话 id（可复制 + 续接提示）/ 任务正文（折叠）/
 * 进度时间线（最近 20 条）/ 在等用户（waitingAll；卡片就在本页输出流顶部）/ 结果正文（Markdown 折叠）/ 错误 / 用量 / 日志路径 / 谁停的。
 * 运行中 / 排队中出「停止该子智能体」（Popconfirm → POST /agent-runner/runs/:id/cancel；成功 toast，等 finished 帧回写；
 * 另一实例的禁用并说明；409 = 已结束 / 另一实例，按提示刷新不报「失败」）。运行中每 3s 刷新兜底，agent_run.event 到达时由
 * useAgentRunSync 失效重拉。所有字段可选：旧行 / 另一实例 / sub-agent 插件的运行缺啥不显示啥。
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Drawer, Popconfirm, Tag, Tooltip, Typography, message } from 'antd';
import { StopOutlined } from '@ant-design/icons';
import type { AgentRunDetail } from '@cpmo/protocol';
import { cancelAgentRun, fetchAgentRun } from '../../api/admin';
import { ApiError } from '../../api/http';
import { formatDurationShort } from '../../api/sessions';
import { CollapsibleText } from '../CollapsibleText';
import { intlTag, useLocale } from '../../i18n/locale';
import { useMessages } from '../../i18n/messages';
import { BG_CONTAINER, BORDER_SUBTLE, FONT_UTILITY, STATUS_CRITICAL, TEXT_SECONDARY } from '../../theme/tokens';
import { AgentRunStatusTag } from './AgentRunStatusTag';
import { agentRunDelegationText, agentRunDisplayName, agentRunDurationMs, agentRunToolsText, isAgentRunLive } from './agentRunText';

const DETAIL_POLL_MS = 3_000;
const HTTP_CONFLICT = 409;

export interface AgentRunDrawerProps {
  /** 要看的运行；undefined = 关着。 */
  runId: string | undefined;
  onClose(): void;
}

function Row({ label, children, mono = false }: { label: string; children: React.ReactNode; mono?: boolean }) {
  return (
    <>
      <span style={{ color: TEXT_SECONDARY }}>{label}</span>
      <span style={{ minWidth: 0, overflowWrap: 'anywhere', fontFamily: mono ? FONT_UTILITY : undefined, fontSize: mono ? 11.5 : undefined }}>{children}</span>
    </>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div style={{ borderTop: `1px solid ${BORDER_SUBTLE}`, paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ fontSize: 12, fontWeight: 600 }}>{title}</div>
      {children}
    </div>
  );
}

export interface AgentRunDetailBodyProps {
  run: AgentRunDetail;
  /** 当前时刻（运行中的用时按它现算）。 */
  now: number;
  /** 运行中 / 排队中点「停止该子智能体」确认后；缺省不出按钮。 */
  onStop?(): void;
  stopping?: boolean;
}

/** 抽屉正文（也可单独静态渲染）：字段网格 + 在等用户 + 任务正文 + 进度 + 结果 + 错误 + 说明。 */
export function AgentRunDetailBody({ run, now, onStop, stopping = false }: AgentRunDetailBodyProps) {
  const words = useMessages().chat.agentRuns;
  const locale = useLocale();
  const live = isAgentRunLive(run.status);
  const durationMs = agentRunDurationMs(run, now);
  const clock = (ts: number): string => new Date(ts).toLocaleTimeString(intlTag(locale), { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  return (
    <div className="cpm-agent-run-detail" data-run-id={run.runId} data-status={run.status} style={{ display: 'flex', flexDirection: 'column', gap: 12, fontSize: 12.5 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <AgentRunStatusTag status={run.status} />
        {durationMs !== undefined && <span style={{ fontFamily: FONT_UTILITY, fontSize: 11, color: TEXT_SECONDARY }}>{formatDurationShort(durationMs)}</span>}
        {run.legacy === true && <Tag style={{ marginInlineEnd: 0 }}>{words.legacy}</Tag>}
        {run.otherInstance === true && <Tag color="gold" style={{ marginInlineEnd: 0 }}>{words.otherInstance}</Tag>}
        <span style={{ flex: 1 }} />
        {live && onStop !== undefined && (
          <Popconfirm title={words.stop} description={words.stopConfirm} okText={words.stop} okButtonProps={{ danger: true }} disabled={run.otherInstance === true} onConfirm={onStop}>
            <Tooltip title={run.otherInstance === true ? words.otherInstance : undefined}>
              <Button size="small" danger icon={<StopOutlined />} disabled={run.otherInstance === true} loading={stopping} aria-label={words.stop}>
                {words.stop}
              </Button>
            </Tooltip>
          </Popconfirm>
        )}
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '84px 1fr', gap: '6px 12px' }}>
        <Row label={words.fields.profile}>
          {run.profile}
          {run.mode !== undefined && <span style={{ color: TEXT_SECONDARY }}> · {words.fields.mode} {run.mode}</span>}
        </Row>
        {run.policy !== undefined && <Row label={words.fields.policy} mono>{run.policy}</Row>}
        {(run.origin?.iteration !== undefined || run.taskRequest !== undefined) && (
          <Row label={words.title}>
            {[agentRunDelegationText(run, words), run.taskRequest !== undefined ? words.delegatedBy(run.taskRequest) : undefined].filter((part) => part !== undefined).join(' · ')}
          </Row>
        )}
        {(run.workdirAbs ?? run.workdir) !== undefined && <Row label={words.fields.workdir} mono>{run.workdirAbs ?? run.workdir}</Row>}
        {run.agentSessionId !== undefined && (
          <Row label={words.fields.session} mono>
            <Typography.Text copyable style={{ fontFamily: FONT_UTILITY, fontSize: 11.5 }}>
              {run.agentSessionId}
            </Typography.Text>
            <span style={{ color: TEXT_SECONDARY, marginLeft: 6, fontFamily: 'inherit', fontSize: 11 }}>{words.resumeHint}</span>
          </Row>
        )}
        {run.stats !== undefined && run.stats.toolCalls > 0 && <Row label={words.fields.timeline}>{agentRunToolsText(run, words)}</Row>}
        {run.usage !== undefined && (
          <Row label={words.fields.usage} mono>
            {[
              run.usage.inputTokens !== undefined ? `in ${run.usage.inputTokens}` : undefined,
              run.usage.outputTokens !== undefined ? `out ${run.usage.outputTokens}` : undefined,
              run.usage.costUsd !== undefined ? `$${run.usage.costUsd.toFixed(4)}` : undefined,
            ]
              .filter((part) => part !== undefined)
              .join(' · ')}
          </Row>
        )}
        {run.logPath !== undefined && <Row label={words.fields.log} mono>{run.logPath}</Row>}
        {run.cancel !== undefined && (
          <Row label={words.fields.cancelBy}>
            {run.cancel.by}
            {run.cancel.reason !== undefined && <span style={{ color: TEXT_SECONDARY }}> · {run.cancel.reason}</span>}
          </Row>
        )}
      </div>
      {run.waitingAll !== undefined && run.waitingAll.length > 0 && (
        <Section title={words.status.running}>
          {run.waitingAll.map((item, index) => (
            <div key={`${item.since}-${index}`} style={{ color: STATUS_CRITICAL }}>
              {item.kind === 'question' ? words.waiting.question(item.text) : words.waiting.approval(item.text)}
            </div>
          ))}
        </Section>
      )}
      {run.taskText !== undefined && run.taskText !== '' && (
        <Section title={words.fields.task}>
          <CollapsibleText text={run.taskText} markdown={false} lines={4} chars={240} fadeTo={BG_CONTAINER} />
        </Section>
      )}
      <Section title={words.fields.timeline}>
        {run.timeline.length === 0 ? (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {words.noProgress}
          </Typography.Text>
        ) : (
          <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
            {run.timeline.map((note, index) => (
              <li key={`${note.at}-${index}`} style={{ display: 'flex', gap: 8 }}>
                <span style={{ fontFamily: FONT_UTILITY, fontSize: 11, color: TEXT_SECONDARY, flex: 'none' }}>{clock(note.at)}</span>
                <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{note.text}</span>
              </li>
            ))}
          </ul>
        )}
        {run.outputTail !== undefined && run.outputTail !== '' && (
          <Typography.Text type="secondary" style={{ fontSize: 12, whiteSpace: 'pre-wrap' }}>
            {run.outputTail}
          </Typography.Text>
        )}
      </Section>
      {run.resultText !== undefined && run.resultText !== '' && (
        <Section title={words.fields.result}>
          <CollapsibleText text={run.resultText} lines={8} chars={480} fadeTo={BG_CONTAINER} />
          {run.resultTruncated === true && run.logPath !== undefined && (
            <Typography.Text type="secondary" style={{ fontSize: 11 }}>
              … {run.logPath}
            </Typography.Text>
          )}
        </Section>
      )}
      {run.error !== undefined && (
        <Section title={words.status.failed}>
          <CollapsibleText text={run.error} markdown={false} lines={5} chars={300} color={STATUS_CRITICAL} fadeTo={BG_CONTAINER} />
        </Section>
      )}
      {run.notes !== undefined && run.notes.length > 0 && (
        <Section title={words.hint}>
          {run.notes.map((note, index) => (
            <Typography.Text key={index} type="secondary" style={{ fontSize: 12 }}>
              {note}
            </Typography.Text>
          ))}
        </Section>
      )}
    </div>
  );
}

export function AgentRunDrawer({ runId, onClose }: AgentRunDrawerProps) {
  const words = useMessages().chat.agentRuns;
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ['agentRun', runId],
    queryFn: () => fetchAgentRun(runId!),
    enabled: runId !== undefined,
    retry: false,
    refetchInterval: (state) => (state.state.data !== undefined && isAgentRunLive(state.state.data.run.status) ? DETAIL_POLL_MS : false),
  });
  const run: AgentRunDetail | undefined = query.data?.run;
  const invalidate = (): void => {
    void queryClient.invalidateQueries({ queryKey: ['agentRun', runId] });
    if (run !== undefined) void queryClient.invalidateQueries({ queryKey: ['agentRuns', run.taskId] });
    void queryClient.invalidateQueries({ queryKey: ['agentRunCounts'] });
  };
  const stopMutation = useMutation({
    mutationFn: () => cancelAgentRun(runId!),
    onSuccess: () => {
      void message.success(words.stopped);
      invalidate();
    },
    onError: (error) => {
      // 409：已经结束 / 另一实例——不是「停止失败」，照服务端说明提示并刷新
      if (error instanceof ApiError && error.status === HTTP_CONFLICT) void message.info(error.message);
      else void message.warning(words.stopFailed(error instanceof Error ? error.message : String(error)));
      invalidate();
    },
  });

  const title = run !== undefined ? `${agentRunDisplayName(run)} · ${run.runId}` : (runId ?? '');

  return (
    <Drawer title={title} width={520} open={runId !== undefined} onClose={onClose} destroyOnClose>
      {run === undefined ? (
        <Typography.Text type="secondary">{query.isError ? String(query.error instanceof Error ? query.error.message : query.error) : '…'}</Typography.Text>
      ) : (
        <AgentRunDetailBody run={run} now={query.dataUpdatedAt || Date.now()} onStop={() => stopMutation.mutate()} stopping={stopMutation.isPending} />
      )}
    </Drawer>
  );
}
