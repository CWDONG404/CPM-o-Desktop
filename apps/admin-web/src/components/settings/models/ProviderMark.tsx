/**
 * 模型列表行首的服务商标记：圆角方块 + 一两个字母（或通用图标），色相按服务商区分、饱和度压低（浅底深字，暗色配色下反过来，见 models.css）。
 * 不用各家商标图：只放字母缩写，避免商标授权问题，也不会和主题打架。字母是机器口径的固定缩写，不进文案包。
 * 超过一两个字母的缩写（如 omni 的 cpm-o）在方块内折成两行显示（models.css 的 .cpm-model-mark 不再 nowrap），不会溢出到条目名称上。
 */
import { ApiOutlined, AudioOutlined, CloudServerOutlined } from '@ant-design/icons';
import type { ModelRole } from './savedModels';

/** 服务商 → 缩写（前台 voiceProviders 与后台 brainProviders 的 id 不重名）。没有的走通用图标。 */
const MONOGRAM: Readonly<Record<string, string>> = {
  omni: 'cpm-o',
  'gpt-live': 'G',
  'moss-live': 'M',
  'gemini-live': 'Ge',
  'qwen-omni-realtime': 'Qw',
  anthropic: 'A',
  openai: 'AI',
  dashscope: 'Q',
  deepseek: 'D',
  zhipu: 'Z',
  moonshot: 'K',
  ollama: 'L',
  custom: 'API',
};

export function providerMonogram(provider: string): string | undefined {
  return MONOGRAM[provider];
}

/** 服务商显示名的短形态（行内标签用）：去掉括号里的补充说明，如「MiniCPM-o（Omni / MiniCPM-o 5.5）」→「MiniCPM-o」。 */
export function providerShortName(name: string): string {
  const cut = name.split(/\s*[（(]/)[0]?.trim() ?? '';
  return cut !== '' ? cut : name;
}

export function ProviderMark({ role, provider }: { role: ModelRole; provider: string }) {
  const monogram = providerMonogram(provider);
  const icon = provider === 'runtime' ? <CloudServerOutlined /> : role === 'voice' ? <AudioOutlined /> : <ApiOutlined />;
  return (
    <span className="cpm-model-mark" data-provider={provider} aria-hidden>
      {monogram ?? icon}
    </span>
  );
}
