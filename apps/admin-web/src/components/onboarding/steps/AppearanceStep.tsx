/**
 * 引导向导 · 外观与配色（可选；偏好之后、完成之前）：直接嵌设置 › 外观的同一个面板 <AppearancePanel>
 * （液态玻璃 / 标准两档 + 配色网格 + 透明度），视图数据、写入与「写入后整页重载」全在面板里，面板以后加的内容这里自动跟上；
 * 默认选中 = 当前外观（新用户 = 液态玻璃 + 海盐蓝）。
 *
 * - 整页重载后仍在本步：当前步只记在 URL `?step=appearance`（location.reload() / 桌面壳「导航到当前地址」都保留查询串）；
 *   本步不打完成标记，向导页也不做「首启自动进引导」判定（那只在开始页），所以重载既不算完成、也不会被弹回欢迎页；
 *   重载前后的滚动位置由向导页在 pagehide 时记下、回来后还原；
 * - 保存失败（AppearanceNotAppliedError = 写入后回读没生效，多半是配置文件锁定；或接口报错）：面板的 onError 交给本步，
 *   在面板下方就地显示本语言原因（设置页是 toast）+「不影响继续」，「下一步 / 跳过这一步」始终可点；在面板里再点选即撤掉旧提示。
 */
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import { Alert, Button, Space, Typography } from 'antd';
import { useMessages } from '../../../i18n/messages';
import { TEXT_SECONDARY } from '../../../theme/tokens';
import { AppearancePanel, describeSaveError } from '../../settings/AppearancePanel';
import type { OnboardingStep } from '../steps';

// ─── 纯展示（无 hooks；单测直接渲染 / 调用） ─────────────────────────────────

export interface AppearanceStepViewProps {
  /** 卡片顶部说明（m.onboarding.steps.appearance.intro：随时可在「设置 › 外观」改、关闭液态玻璃更省资源）。 */
  intro: string;
  /** 外观面板（<AppearancePanel onError=… />）。 */
  panel: ReactNode;
  /** 保存失败的原因（本语言，describeSaveError 的结果）；undefined = 没出错。 */
  error?: string;
  /** 出错时追加的一句「不影响继续」（m.onboarding.appearance.continueHint）。 */
  continueHint: string;
  nextLabel: string;
  skipLabel: string;
  onNext(): void;
  onSkip(): void;
  onDismissError(): void;
  /** 在面板里点选 / 回车 / 空格（新一次操作开始）：撤掉旧的错误提示，新的失败会再报。 */
  onPanelInput(): void;
  /** 卡片尾部（出错提示 + 按钮行）的外层：出错时容器把它整块滚进视野，提示和「下一步」一起露出来。 */
  tailRef?: Ref<HTMLDivElement>;
}

export function AppearanceStepView({ intro, panel, error, continueHint, nextLabel, skipLabel, onNext, onSkip, onDismissError, onPanelInput, tailRef }: AppearanceStepViewProps) {
  const onPanelKey = (event: KeyboardEvent): void => {
    if (event.key === 'Enter' || event.key === ' ') onPanelInput();
  };
  return (
    <div className="cpm-onboarding-appearance-step" data-namespace="appearance">
      <Typography.Paragraph style={{ color: TEXT_SECONDARY, fontSize: 13.5, lineHeight: 1.7, marginBottom: 18 }}>{intro}</Typography.Paragraph>
      <div className="cpm-onboarding-appearance-panel" onClickCapture={onPanelInput} onKeyDownCapture={onPanelKey}>
        {panel}
      </div>
      <div ref={tailRef} className="cpm-onboarding-appearance-tail">
        {error !== undefined && (
          <Alert className="cpm-onboarding-appearance-error" style={{ marginTop: 16 }} type="warning" showIcon message={error} description={continueHint} closable onClose={onDismissError} />
        )}
        {/* 点选即已应用（整页重载 / 透明度当场生效），这里没有「保存」：两个按钮都只是往下走；写入失败时照样可点 */}
        <Space wrap style={{ marginTop: 20 }}>
          <Button type="primary" onClick={onNext}>
            {nextLabel}
          </Button>
          <Button onClick={onSkip}>{skipLabel}</Button>
        </Space>
      </div>
    </div>
  );
}

// ─── 容器：嵌面板、接住写入失败 ────────────────────────────────────────────

export interface AppearanceStepProps {
  step: OnboardingStep;
  onNext: () => void;
  onSkip: () => void;
}

export function AppearanceStep({ step, onNext, onSkip }: AppearanceStepProps) {
  const m = useMessages();
  // 存原始错误，渲染时按当前语言出原因（引导右上角换语言即时跟着变）
  const [failure, setFailure] = useState<{ cause: unknown } | null>(null);
  const tailRef = useRef<HTMLDivElement>(null);
  // 出错：把提示 + 按钮行滚进视野（点的往往是配色网格下半截，提示出现在面板下方）
  useEffect(() => {
    if (failure !== null) tailRef.current?.scrollIntoView({ block: 'nearest' });
  }, [failure]);

  return (
    <AppearanceStepView
      intro={step.intro}
      panel={<AppearancePanel onError={(cause) => setFailure({ cause })} />}
      {...(failure !== null ? { error: describeSaveError(failure.cause, m.settings.appearance) } : {})}
      continueHint={m.onboarding.appearance.continueHint}
      nextLabel={m.common.next}
      skipLabel={m.common.skipStep}
      onNext={onNext}
      onSkip={onSkip}
      onDismissError={() => setFailure(null)}
      onPanelInput={() => setFailure(null)}
      tailRef={tailRef}
    />
  );
}
