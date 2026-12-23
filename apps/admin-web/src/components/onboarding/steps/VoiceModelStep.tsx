/**
 * 引导向导 · 第 1 步 语音模型（MiniCPM-o 5.5）：通用配置步骤（backendWsUrl / backendToken / dialect，可测试连接）。
 * 保存时若当前选中的是账户提供方代管的来源（登录过账户又选了进阶），一并清空 activeEntryId（ext/account 的 releaseManagedChoice），免得开会话时被代管选择覆盖。
 */
import { ConfigStep } from '../ConfigStep';
import { releaseManagedChoice } from '../../../ext/account';
import type { OnboardingStep } from '../steps';

export interface VoiceModelStepProps {
  step: OnboardingStep;
  onNext: () => void;
  onSkip: () => void;
}

export function VoiceModelStep({ step, onNext, onSkip }: VoiceModelStepProps) {
  return <ConfigStep step={step} onNext={onNext} onSkip={onSkip} prepareChanges={releaseManagedChoice} />;
}
