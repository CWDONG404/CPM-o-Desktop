/**
 * 单测用的假语音模型预设（ext/voice-presets 扩展点）。
 *
 * 公共面的用例只验「入口接没接对」，不依赖本发行自带的那条预设（它的服务商、官方地址、文案都是它自己的事）：
 * 内容断言钉在这份 fixture 上，自带预设的取值由它自己的用例守（那份只在带它的发行里存在）。
 * 这样同一组用例在带预设的内部树和一条预设都没有的公开树上都成立。
 */
import { clearVoicePresets, registerVoicePreset, voicePresets, type VoicePreset, type VoicePresetWords } from '../../src/ext/voice-presets/registry';

/** 假预设的地址：文档保留示例主机，任何发行版里都不会真有人连它。 */
export const FAKE_PRESET_URL = 'wss://voice.example.com/v1/realtime';

/**
 * 假预设的文案：**刻意全是拉丁字母**。渲染类用例要在六个语言下都断言「非中文语言的页面里不出现中文」，
 * 夹具自己带中文会把那条断言弄成假红；自带预设的文案本地化由它自己的用例验。
 */
export const FAKE_PRESET_WORDS: VoicePresetWords = {
  label: 'Example Live',
  action: 'Add Example Live',
  help: 'Realtime endpoint of the example provider: opens the editor with the address and dialect filled in; paste your own API key',
};

export function fakeVoicePreset(overrides: Partial<VoicePreset> = {}): VoicePreset {
  return {
    id: 'example-live',
    provider: 'moss-live',
    backendWsUrl: FAKE_PRESET_URL,
    dialect: 'moss-live',
    tlsInsecureSkipVerify: false,
    standaloneEnabled: false,
    systemSegments: [],
    systemRefAudioPath: '',
    ttsPromptAudioPath: '',
    unitPolicy: {},
    checkpointProfileId: '',
    decodingPolicy: 'constrained_decoding',
    words: () => FAKE_PRESET_WORDS,
    ...overrides,
  };
}

/**
 * 把注册表换成「只有这一条假预设」，返回复原函数。
 * 注册表是模块级状态，vitest 按文件隔离模块，所以这里的改动不会漏到别的测试文件。
 */
export function useFakeVoicePreset(preset: VoicePreset = fakeVoicePreset()): () => void {
  const previous = [...voicePresets()];
  clearVoicePresets();
  registerVoicePreset(preset);
  return () => {
    clearVoicePresets();
    for (const item of previous) registerVoicePreset(item);
  };
}

/** 把注册表清空（公开发行的缺省形态：一条预设都没带），返回复原函数。 */
export function useNoVoicePresets(): () => void {
  const previous = [...voicePresets()];
  clearVoicePresets();
  return () => {
    for (const item of previous) registerVoicePreset(item);
  };
}
