/**
 * 开始页 / 会话选项按它判断当前前台是不是 GPT-Live（不支持视频、摘要里标出来）；判定用 voiceProviders.isGptLiveDialect——
 */
import { useConfig } from './useConfig';

export function useVoiceDialect(): string {
  const { data } = useConfig('o5-adapter');
  const value = data?.fields.find((field) => field.key === 'dialect')?.value;
  return typeof value === 'string' ? value.trim() : '';
}
