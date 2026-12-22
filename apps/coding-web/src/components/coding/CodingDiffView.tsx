/** 会话改动（GET /coding/sessions/:id/diff）：stat + 统一 diff（+/- 着色）+ 截断提示 + 未跟踪文件。 */
import { ReloadOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import { Button, Typography } from 'antd';
import { codingDiffKey, fetchCodingDiff } from '../../api/coding';
import { useMessages } from '../../i18n/messages';
import { FONT_UTILITY, STATUS_WARNING, TEXT_SECONDARY } from '../../theme/tokens';

function lineClass(line: string): string {
  if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) return 'is-meta';
  if (line.startsWith('@@')) return 'is-hunk';
  if (line.startsWith('+')) return 'is-add';
  if (line.startsWith('-')) return 'is-del';
  return '';
}

export function CodingDiffView({ sessionId }: { sessionId: string }) {
  const words = useMessages().coding.diff;
  const query = useQuery({ queryKey: codingDiffKey(sessionId), queryFn: () => fetchCodingDiff(sessionId), retry: false, staleTime: 5_000 });
  const diff = query.data;
  if (query.isPending) return <Typography.Text type="secondary">{words.loading}</Typography.Text>;
  if (query.isError || diff === undefined) return <Typography.Text type="danger">{query.error instanceof Error ? query.error.message : String(query.error ?? '')}</Typography.Text>;
  const empty = diff.available && diff.patch.trim() === '' && diff.untracked.length === 0;
  return (
    <div className="cpm-coding-diff" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={{ flex: 1, fontFamily: FONT_UTILITY, fontSize: 11, color: TEXT_SECONDARY, overflowWrap: 'anywhere' }}>{diff.cwd}</span>
        <Button size="small" type="text" icon={<ReloadOutlined />} loading={query.isFetching} onClick={() => void query.refetch()}>
          {words.refresh}
        </Button>
      </div>
      {!diff.available ? (
        <Typography.Text type="secondary">
          {words.unavailable}
          {diff.reason !== undefined ? ` · ${diff.reason}` : ''}
        </Typography.Text>
      ) : empty ? (
        <Typography.Text type="secondary">{words.noChanges}</Typography.Text>
      ) : (
        <>
          {diff.stat.trim() !== '' && <pre className="cpm-coding-diff-stat">{diff.stat.trimEnd()}</pre>}
          {diff.patch.trim() !== '' && (
            <pre className="cpm-coding-diff-patch">
              {diff.patch.split('\n').map((line, index) => (
                <span key={index} className={lineClass(line)}>
                  {line}
                  {'\n'}
                </span>
              ))}
            </pre>
          )}
          {diff.truncated && <div style={{ fontSize: 12, color: STATUS_WARNING }}>{words.truncated}</div>}
          {diff.untracked.length > 0 && (
            <div>
              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>{words.untracked}</div>
              <pre className="cpm-coding-diff-stat">{diff.untracked.join('\n')}</pre>
            </div>
          )}
        </>
      )}
    </div>
  );
}
