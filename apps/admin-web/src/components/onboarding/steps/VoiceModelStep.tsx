/**
 * 引导向导 · 第 1 步 语音模型（MiniCPM-o 5.5）：通用配置步骤（backendWsUrl / backendToken / dialect，可测试连接）
 * + 表单下方的「拉取部署原生配方」（MiniCPM-o-Demo 系网关部署在 HTTP 面自报 System Segments / 参考音频 / TTS Prompt 音频）。
 * 保存时若当前选中的是账户提供方代管的来源（登录过账户又选了进阶），一并清空 activeEntryId（ext/account 的 releaseManagedChoice），免得开会话时被代管选择覆盖。
 */
import { Typography } from 'antd';
import { useMessages } from '../../../i18n/messages';
import { O5NativeRecipeAction } from '../../O5NativeRecipeAction';
import { BORDER_SUBTLE, TEXT_PRIMARY, TEXT_SECONDARY } from '../../../theme/tokens';
import { ConfigStep } from '../ConfigStep';
import { releaseManagedChoice } from '../../../ext/account';
import type { OnboardingStep } from '../steps';

export interface VoiceModelStepProps {
  step: OnboardingStep;
  onNext: () => void;
  onSkip: () => void;
}

export function VoiceModelStep({ step, onNext, onSkip }: VoiceModelStepProps) {
  const m = useMessages();
  return (
    <ConfigStep
      step={step}
      onNext={onNext}
      onSkip={onSkip}
      prepareChanges={releaseManagedChoice}
      below={
        <div className="cpm-onboarding-o5-recipe" style={{ borderTop: `1px solid ${BORDER_SUBTLE}`, paddingTop: 16 }}>
          <div style={{ fontSize: 13, fontWeight: 600, color: TEXT_PRIMARY, marginBottom: 6 }}>{m.onboarding.voice.recipeTitle}</div>
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
            <O5NativeRecipeAction />
            <Typography.Text style={{ color: TEXT_SECONDARY, fontSize: 12, lineHeight: 1.6, flex: '1 1 320px' }}>{m.onboarding.voice.recipeHint}</Typography.Text>
          </div>
        </div>
      }
    />
  );
}
