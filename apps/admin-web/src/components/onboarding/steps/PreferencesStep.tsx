/**
 * 引导向导 · 第 5 步 偏好（可选）：权限档位三选一卡（选中即保存）+ 唤醒词表单（perception.kwsEnabled / keywords，保存并继续）。
 * 权限卡放在表单上方：表单自己的「保存并继续 / 跳过这一步」按钮行留在卡片最底部，顺手往下走。
 */
import { useMessages } from '../../../i18n/messages';
import { TEXT_PRIMARY, TEXT_SECONDARY } from '../../../theme/tokens';
import { ConfigStep } from '../ConfigStep';
import { PermissionTierCards } from '../PermissionTierCards';
import type { OnboardingStep } from '../steps';

export interface PreferencesStepProps {
  step: OnboardingStep;
  onNext: () => void;
  onSkip: () => void;
}

export function PreferencesStep({ step, onNext, onSkip }: PreferencesStepProps) {
  const m = useMessages();
  return (
    <ConfigStep
      step={step}
      onNext={onNext}
      onSkip={onSkip}
      above={
        <>
          <PermissionTierCards />
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 12, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 13, fontWeight: 600, color: TEXT_PRIMARY }}>{m.onboarding.preferences.kwsTitle}</span>
            <span style={{ fontSize: 12, color: TEXT_SECONDARY }}>{m.onboarding.preferences.kwsHint}</span>
          </div>
        </>
      }
    />
  );
}
