/**
 * 前台运行协议 hook：读 o5-adapter.dialect（semantic-v3 / semantic-v4 / realtime-plain / gpt-live；配置面没到 → 空串）。
 * 开始页 / 会话选项按它判断当前前台是不是 GPT-Live（不支持视频、摘要里标出来）；判定用 voiceProviders.isGptLiveDialect——
 * 除 gpt-live 外都算 MiniCPM-o 5.5（semantic-v4 同 v3）；要区分 v4 用 voiceProviders.isSemanticV4Dialect。
 */
import { useConfig } from './useConfig';

export function useVoiceDialect(): string {
  const { data } = useConfig('o5-adapter');
  const value = data?.fields.find((field) => field.key === 'dialect')?.value;
  return typeof value === 'string' ? value.trim() : '';
}
