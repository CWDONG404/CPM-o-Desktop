/**
 * 二级「高级设置」弹窗（AdvancedSettingsHost 挂一次，读 useAdvancedSettings().target）：
 * - antd Modal，zIndex 1100 压在主弹窗（1000）之上，1040 宽、居中、无 footer、Esc / 蒙层可关、关闭即销毁内容；
 * - 尺寸固定（宽 ADVANCED_MODAL_WIDTH、高 min(680px, 100vh - 120px)）：左栏 = 自绘头部（标题 + 搜索框）+ 滚动主体 + 可选脚部，
 *   右栏 = 侧边解释面板（SettingsHelpPanel，与主弹窗右栏同一组件；没有悬停时显示配置面的说明）。说明长短、搜索结果多少、
 *   测试连接结果都只在各自的栏里变，弹窗本身不跟着伸缩（用户反馈 10-10：底部说明条随悬停变高，整个弹窗跟着闪）；
 * - 主体：CompactNamespaceRows（tier / showLocked / focusField / exclude / filter）；
 * - 配置面 checkable 时脚部给「测试连接」（useConfigCheck，结果单行 Alert，过长省略、悬停看全文）。
 * 关闭动画期间 target 已是 null：用最后一次的目标继续渲染内容，避免淡出时弹窗先变空；主体卸载时顺手 clear 掉悬停条目（行没机会触发 mouseleave）。
 */
import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Input, Modal } from 'antd';
import { useConfig, useConfigCheck } from '../../../hooks/useConfig';
import { useMessages } from '../../../i18n/messages';
import { TEXT_PRIMARY } from '../../../theme/tokens';
import { useAdvancedSettings, type AdvancedSettingsTarget } from '../../../store/advancedSettings';
import { useSettingsHelp, type SettingsHelpEntry } from '../../../store/settingsHelp';
import { SettingsHelpPanel } from '../modal/SettingsHelpPanel';
import type { ConfigCheckResult } from '../../../types/api';
import { CompactNamespaceRows, COMPACT_THEME_STYLE } from './CompactNamespaceRows';
import type { ComponentType } from 'react';
import { AsrLocalModelCard } from '../AsrLocalModelCard';
import { EmbeddingLocalModelCard } from '../EmbeddingLocalModelCard';
import { SpeakerLockModelCard } from '../SpeakerLockModelCard';

/** 配置面专属的附加区块（挂在行列表之上）：本机模型的下载 / 进度 / 删除卡，原来挂在老设置页对应配置面下方；声纹锁的默认模型卡同一机制。 */
const NAMESPACE_EXTRAS: Readonly<Record<string, ComponentType>> = { asr: AsrLocalModelCard, search: EmbeddingLocalModelCard, speakerLock: SpeakerLockModelCard };
import { ADVANCED_MODAL_WIDTH, ADVANCED_MODAL_Z_INDEX } from './compactModel';

/** 弹窗标题：局部视图（只看高级档 / 扣掉了卡上字段）带「· 高级设置」后缀；整面视图就是配置面名。 */
export function advancedModalTitle(label: string, target: Pick<AdvancedSettingsTarget, 'tier' | 'exclude'>, suffix: string): string {
  const partial = target.tier === 'advanced' || (target.exclude?.length ?? 0) > 0;
  return partial ? `${label} · ${suffix}` : label;
}

/** 侧边解释面板没有悬停条目时显示什么：配置面标题 + 说明（配置面还没加载到为 null，面板显示「悬停任一项查看说明」）。 */
export function advancedPaneHelp(pane: { label: string; description?: string } | undefined): SettingsHelpEntry | null {
  if (pane === undefined) return null;
  return { title: pane.label, ...(pane.description !== undefined && pane.description !== '' ? { text: pane.description } : {}) };
}

export function AdvancedSettingsBody({ target }: { target: AdvancedSettingsTarget }) {
  const m = useMessages();
  const t = m.settings.compact;
  const { data } = useConfig(target.namespace);
  const check = useConfigCheck(target.namespace);
  const clear = useSettingsHelp((state) => state.clear);
  const [filter, setFilter] = useState('');
  const [result, setResult] = useState<ConfigCheckResult | { error: string }>();
  // 关闭弹窗时正悬停的行不会收到 mouseleave：卸载时把悬停条目清掉，右侧面板回落到分组说明
  useEffect(() => () => clear(), [clear]);
  const title = data === undefined ? target.namespace : advancedModalTitle(data.label, target, t.advancedTitle);
  const Extra = NAMESPACE_EXTRAS[target.namespace];
  const outcome =
    result === undefined
      ? undefined
      : 'error' in result
        ? { type: 'error' as const, text: `${m.settings.namespacePanel.checkFailed}：${result.error}` }
        : result.ok
          ? { type: 'success' as const, text: `${m.settings.namespacePanel.connected(result.latencyMs)} · ${result.detail}` }
          : { type: 'warning' as const, text: `${m.settings.namespacePanel.notConnected}：${result.detail}` };
  return (
    <div className="cpm-cfg-advanced" data-namespace={target.namespace} data-tier={target.tier} style={COMPACT_THEME_STYLE}>
      <div className="cpm-cfg-advanced-main">
        <header className="cpm-cfg-advanced-head">
          <div className="cpm-cfg-advanced-title" style={{ color: TEXT_PRIMARY }} title={title}>
            {title}
          </div>
          <Input.Search allowClear size="small" className="cpm-cfg-advanced-search" placeholder={t.searchPlaceholder} value={filter} onChange={(event) => setFilter(event.target.value)} aria-label={t.searchPlaceholder} />
        </header>
        <div className="cpm-cfg-advanced-body">
          {Extra !== undefined && (
            <div className="cpm-cfg-advanced-extra" data-namespace={target.namespace}>
              <Extra />
            </div>
          )}
          <CompactNamespaceRows namespace={target.namespace} tier={target.tier} showLocked focusField={target.focusField} exclude={target.exclude} filter={filter} />
        </div>
        {data?.checkable === true && (
          <footer className="cpm-cfg-advanced-foot">
            <Button
              size="small"
              loading={check.isPending}
              onClick={() =>
                check.mutate(undefined, {
                  onSuccess: (checked) => setResult(checked),
                  onError: (failure) => setResult({ error: failure instanceof Error ? failure.message : String(failure) }),
                })
              }
            >
              {m.common.testConnection}
            </Button>
            {outcome !== undefined && <Alert className="cpm-cfg-advanced-result" type={outcome.type} showIcon message={<span title={outcome.text}>{outcome.text}</span>} />}
          </footer>
        )}
      </div>
      <SettingsHelpPanel className="cpm-cfg-advanced-side" fallback={advancedPaneHelp(data)} />
    </div>
  );
}

/** 挂一次（主弹窗 body 内）。 */
export function AdvancedSettingsHost() {
  const target = useAdvancedSettings((state) => state.target);
  const close = useAdvancedSettings((state) => state.close);
  const last = useRef<AdvancedSettingsTarget | null>(null);
  if (target !== null) last.current = target;
  const shown = target ?? last.current;
  return (
    <Modal
      open={target !== null}
      onCancel={close}
      footer={null}
      width={ADVANCED_MODAL_WIDTH}
      centered
      maskClosable
      keyboard
      destroyOnHidden
      zIndex={ADVANCED_MODAL_Z_INDEX}
      className="cpm-cfg-advanced-modal"
      styles={{ content: { padding: 0 }, body: { padding: 0 } }}
    >
      {shown !== null && <AdvancedSettingsBody key={`${shown.namespace}:${shown.tier}`} target={shown} />}
    </Modal>
  );
}
