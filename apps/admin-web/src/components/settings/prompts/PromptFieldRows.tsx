/**
 * 系统提示词组里的配置行：某配置面的指定几个字段（内置语种的任务提示词 / 委派纪律、brain.systemPrompt），逐个渲染成紧凑行
 * （CompactFieldRow：名称在前 · 「编辑文本」多行弹窗在后 · 改完即存；值≠默认时名称旁「恢复默认」）。
 * 这些字段被 promptFields.rowHiddenFieldsOf 从通用紧凑行里排除了，所以这里不走 CompactNamespaceRows，直接按 descriptor 取字段。
 * - 体检报了「提示词可能已过期」且命中本行：行下方挂 StalePromptNotice（与就绪清单同一套原因文案；恢复默认确认后才写），
 *   这时行内的「恢复默认」不再重复出；
 * - focusField：深链 ?ns=&field= 命中时滚到该行并高亮（useFocusFlash，data-key=字段键）；
 * - 配置面里没有的键（老服务端）跳过不出。
 */
import { useMemo, useRef, type ReactNode } from 'react';
import { Alert, Spin } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchHealthPrecheck } from '../../../api/admin';
import { useConfig, useConfigMutation } from '../../../hooks/useConfig';
import { PRECHECK_QUERY_KEY } from '../../../hooks/useSetupChecklist';
import { useMessages } from '../../../i18n/messages';
import { StalePromptNotice } from '../../setup/StalePromptNotice';
import { stalePromptFindings } from '../../setup/setupModel';
import type { ConfigFieldDescriptor, StalePromptFinding } from '../../../types/api';
import { CompactFieldRow } from '../compact/CompactFieldRow';
import { COMPACT_THEME_STYLE } from '../compact/CompactNamespaceRows';
import { toCompactRow } from '../compact/compactModel';
import { useFocusFlash } from '../compact/useFocusFlash';

const PRECHECK_STALE_MS = 30_000;

export interface PromptFieldRowsProps {
  namespace: string;
  keys: readonly string[];
  focusField?: string;
  /** 每行名称旁追加的小标记（如 brain.systemPrompt 的「各语种共用」）。 */
  extraMeta?: ReactNode;
}

/** 按 keys 顺序取 descriptor 里存在的字段。 */
export function pickPromptFields(fields: readonly ConfigFieldDescriptor[] | undefined, keys: readonly string[]): ConfigFieldDescriptor[] {
  if (fields === undefined) return [];
  return keys.map((key) => fields.find((field) => field.key === key)).filter((field): field is ConfigFieldDescriptor => field !== undefined);
}

function StaleNotice({ namespace, field, finding }: { namespace: string; field: ConfigFieldDescriptor; finding: StalePromptFinding }) {
  const queryClient = useQueryClient();
  const mutation = useConfigMutation(namespace);
  return (
    <div className="cpm-prompt-stale" style={{ margin: '4px 0 8px' }}>
      <StalePromptNotice
        finding={finding}
        restoring={mutation.isPending}
        onRestore={() => mutation.mutate({ [field.key]: field.defaultValue }, { onSuccess: () => void queryClient.invalidateQueries({ queryKey: PRECHECK_QUERY_KEY }) })}
      />
    </div>
  );
}

export function PromptFieldRows({ namespace, keys, focusField, extraMeta }: PromptFieldRowsProps) {
  const m = useMessages();
  const { data, isLoading, error } = useConfig(namespace);
  const fields = useMemo(() => pickPromptFields(data?.fields, keys), [data, keys]);
  const precheck = useQuery({ queryKey: PRECHECK_QUERY_KEY, queryFn: fetchHealthPrecheck, retry: false, staleTime: PRECHECK_STALE_MS });
  const findings = stalePromptFindings(precheck.data?.items).filter((item) => item.namespace === namespace);
  const rootRef = useRef<HTMLDivElement>(null);
  const flashKey = useFocusFlash(rootRef, focusField, data !== undefined);
  if (isLoading && data === undefined) return <Spin size="small" style={{ display: 'block', margin: '12px auto' }} />;
  if (error || data === undefined) {
    return <Alert type="error" showIcon message={m.settings.namespacePanel.loadFailed(namespace)} description={error !== null && error !== undefined ? String(error) : undefined} />;
  }
  return (
    <div ref={rootRef} className="cpm-cfg-rows cpm-prompt-rows" data-namespace={namespace} style={COMPACT_THEME_STYLE}>
      {fields.map((field) => {
        const finding = findings.find((item) => item.key === field.key);
        return (
          <div key={field.key} className="cpm-prompt-row">
            <CompactFieldRow namespace={namespace} row={toCompactRow(field)} focused={flashKey === field.key} multiline restorable={finding === undefined} extraMeta={extraMeta} />
            {finding !== undefined && <StaleNotice namespace={namespace} field={field} finding={finding} />}
          </div>
        );
      })}
    </div>
  );
}
