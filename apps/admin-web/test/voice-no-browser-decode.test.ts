/**
 * 守卫：音色相关前端源码不在浏览器里解码 / 转码音频（Electron 里浏览器解码会让渲染进程崩溃，桌面版 WKWebView 也不能只靠 Chrome 验证）——
 * 解码转换、首尾静音修剪、时长 / 有声校验全在服务端（POST /voices/check、POST /voices），前端只传原文件字节；
 * 录一段用会话同款采集管线（utils/audio.createMicCapture），不用浏览器的录音编码器。
 * 下面这些文件里不得出现三个 API 名（连注释也不写，免得有人照着注释加回来）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(__dirname, '../src');
const FORBIDDEN = ['decodeAudioData', 'OfflineAudioContext', 'MediaRecorder'] as const;

/** 音色相关源码：voices 组件目录整个 + 各处的音色文件。 */
function voiceSources(): string[] {
  const dir = path.join(SRC, 'components/settings/models/voices');
  const files = fs.readdirSync(dir).map((name) => path.join(dir, name));
  const singles = [
    'utils/voiceAudio.ts',
    'utils/voiceMedia.ts',
    'utils/voiceLibrary.ts',
    'api/voices.ts',
    'hooks/useVoices.ts',
    'store/voicePreview.ts',
    'store/sessionVoice.ts',
    'components/start/startVoice.ts',
    'components/start/StartVoiceSelect.tsx',
    'components/chat/SessionVoiceNotice.tsx',
  ].map((file) => path.join(SRC, file));
  return [...files, ...singles];
}

describe('音色前端不在浏览器里解码 / 转码', () => {
  it('音色相关源码里不出现浏览器解码 / 录音编码 API', () => {
    const files = voiceSources();
    expect(files.length).toBeGreaterThan(10);
    const offenders: string[] = [];
    for (const file of files) {
      expect(fs.existsSync(file), file).toBe(true);
      const text = fs.readFileSync(file, 'utf8');
      for (const api of FORBIDDEN) if (text.includes(api)) offenders.push(`${path.relative(SRC, file)}: ${api}`);
    }
    expect(offenders).toEqual([]);
  });
});
