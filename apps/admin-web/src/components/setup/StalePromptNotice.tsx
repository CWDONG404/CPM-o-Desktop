/**
 * 设置页字段旁的「提示词可能已过期」提醒（与就绪清单的提醒行同一套文案与原因）：
 * 只提醒、不改值——用户点「恢复默认」并确认后才由面板写回默认值（原内容留在配置历史里）；
 * 值来自配置文件时没有按钮，改说去配置文件里改。
 */
import { Alert, Button, Popconfirm } from 'antd';
import { useMessages } from '../../i18n/messages';
import type { StalePromptFinding } from '../../types/api';
import { describeStalePromptReasons } from './setupModel';

export function StalePromptNotice({ finding, restoring, onRestore }: { finding: StalePromptFinding; restoring: boolean; onRestore: () => void }) {
  const t = useMessages().setup.promptFreshness;
  const fromFile = finding.fromFile === true;
  return (
    <Alert
      className="cpm-stale-prompt-notice"
      data-field={`${finding.namespace}.${finding.key}`}
      type="warning"
      showIcon
      message={t.notice(describeStalePromptReasons(finding, t))}
      description={fromFile ? t.fileHint : undefined}
      action={
        fromFile ? undefined : (
          <Popconfirm title={t.restoreConfirm} okText={t.restoreConfirmOk} onConfirm={onRestore}>
            <Button size="small" loading={restoring}>
              {t.restore}
            </Button>
          </Popconfirm>
        )
      }
    />
  );
}
