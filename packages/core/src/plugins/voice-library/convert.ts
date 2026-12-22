/**
 * 音色库的格式转换（服务端唯一的解码点；前端只传原文件字节，不用 WebAudio 解码——各家 WebView 的解码不可靠，
 * Electron 渲染进程里 decodeAudioData 甚至会直接崩）：
 * - WAV 且编码我们自己解得了（PCM 8/16/24/32、float32/64）→ 原样交给 audio.ts 规整；
 * - 其它（mp3 / m4a / aac / flac / ogg / caf / aiff / webm，或 ADPCM 之类的 WAV）→ 写进临时目录，先交 macOS 自带的 afconvert，
 *   失败或没有再交 ffmpeg（PATH / Homebrew），转成 16 kHz 单声道 PCM16 WAV；都转不了如实拒绝（不兜底、不假装成功）。
 * 子进程有超时；临时目录用完即删。
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { prepareSpawn, preparedSpawnOptions, resolveExecutable } from '../../services/platform-exec';
import { parseWav, supportedWavFormat } from '../o5-adapter/init-audio';
import { VoiceLibraryError } from './audio';

const run = promisify(execFile);

/** 转换子进程超时（60 秒以内的人声转换在本机是亚秒级；给慢机器留余量）。 */
export const VOICE_CONVERT_TIMEOUT_MS = 30_000;

export interface ConverterTools {
  /** afconvert 的路径（缺省 /usr/bin/afconvert，存在才用；null = 不用）。 */
  afconvert?: string | null;
  /** ffmpeg 的路径（缺省在 PATH 与 /opt/homebrew/bin、/usr/local/bin 里找；null = 不用）。 */
  ffmpeg?: string | null;
  timeoutMs?: number;
}

export interface ConvertedAudio {
  wav: Buffer;
  /** 原本就是我们解得了的 WAV（未经转换；规整时可保留原字节）。 */
  original: boolean;
  /** 用了哪个工具（original 时为 undefined）。 */
  via?: 'afconvert' | 'ffmpeg';
  /** 按文件头认出来的容器（日志 / 错误提示用）。 */
  container: string;
}

const isWav = (bytes: Buffer): boolean => bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE';

/** 按文件头认容器（认不出回 undefined）。 */
export function sniffContainer(bytes: Buffer): string | undefined {
  if (isWav(bytes)) return 'wav';
  const head4 = bytes.toString('ascii', 0, 4);
  if (bytes.length >= 3 && bytes.toString('ascii', 0, 3) === 'ID3') return 'mp3';
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0) return (bytes[1]! & 0x06) === 0 ? 'aac' : 'mp3';
  if (bytes.length >= 8 && bytes.toString('ascii', 4, 8) === 'ftyp') return 'm4a';
  if (head4 === 'OggS') return 'ogg';
  if (head4 === 'fLaC') return 'flac';
  if (head4 === 'caff') return 'caf';
  if (head4 === 'FORM' && bytes.length >= 12 && ['AIFF', 'AIFC'].includes(bytes.toString('ascii', 8, 12))) return 'aiff';
  if (bytes.length >= 4 && bytes.readUInt32BE(0) === 0x1a45dfa3) return 'webm';
  return undefined;
}

/** PATH 之后再找的目录（Homebrew；只在 POSIX 上有意义）。 */
const EXTRA_TOOL_DIRS: readonly string[] = ['/opt/homebrew/bin', '/usr/local/bin'];

/** 在 PATH（与 Homebrew 目录）里找转换工具；Windows 按 PATHEXT 认 ffmpeg.exe（见 services/platform-exec）。 */
function findOnPath(name: string, platform: NodeJS.Platform = process.platform): string | undefined {
  return resolveExecutable(name, { platform, ...(platform !== 'win32' ? { extraDirs: EXTRA_TOOL_DIRS } : {}) });
}

function resolveTools(tools: ConverterTools): { afconvert?: string; ffmpeg?: string } {
  const afconvert = tools.afconvert === null ? undefined : (tools.afconvert ?? (fs.existsSync('/usr/bin/afconvert') ? '/usr/bin/afconvert' : undefined));
  const ffmpeg = tools.ffmpeg === null ? undefined : (tools.ffmpeg ?? findOnPath('ffmpeg'));
  return { ...(afconvert !== undefined ? { afconvert } : {}), ...(ffmpeg !== undefined ? { ffmpeg } : {}) };
}

/** 安全的扩展名：认出来的容器优先，其次原文件名的扩展名（只留字母数字），都没有用 bin。 */
function extensionFor(container: string | undefined, filename: string | undefined): string {
  if (container !== undefined) return container;
  const ext = path.extname(filename ?? '').slice(1).toLowerCase().replace(/[^a-z0-9]/g, '');
  return ext !== '' && ext.length <= 8 ? ext : 'bin';
}

/** 原文件字节 → 我们解得了的 WAV（失败抛 VoiceLibraryError：invalid_audio / unsupported_format）。 */
export async function convertToWav(bytes: Buffer, filename: string | undefined, tools: ConverterTools = {}): Promise<ConvertedAudio> {
  const container = sniffContainer(bytes);
  if (container === 'wav') {
    try {
      if (supportedWavFormat(parseWav(bytes))) return { wav: bytes, original: true, container };
    } catch {
      // 头坏了：交给工具试试
    }
  }
  const { afconvert, ffmpeg } = resolveTools(tools);
  const label = container ?? (path.extname(filename ?? '').slice(1).toLowerCase() || '未知');
  if (afconvert === undefined && ffmpeg === undefined) {
    throw new VoiceLibraryError('unsupported_format', `这台电脑上没有能转换这种音频（${label}）的工具：请换成 WAV 文件再导入`, { format: label });
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmh-voice-'));
  const input = path.join(dir, `input.${extensionFor(container, filename)}`);
  const output = path.join(dir, 'output.wav');
  const timeout = tools.timeoutMs ?? VOICE_CONVERT_TIMEOUT_MS;
  try {
    fs.writeFileSync(input, bytes);
    const attempts: Array<['afconvert' | 'ffmpeg', string, string[]]> = [];
    if (afconvert !== undefined) attempts.push(['afconvert', afconvert, ['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1', input, output]]);
    if (ffmpeg !== undefined) {
      attempts.push(['ffmpeg', ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', input, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 'wav', output]]);
    }
    for (const [via, bin, args] of attempts) {
      fs.rmSync(output, { force: true });
      try {
        // Windows：.cmd 包装经 cmd.exe、不弹控制台窗口；起不来 / 失败都换下一个工具
        const launch = prepareSpawn(bin, args);
        await run(launch.command, launch.args, { timeout, maxBuffer: 1024 * 1024, ...preparedSpawnOptions(launch) });
      } catch {
        continue;
      }
      if (!fs.existsSync(output)) continue;
      const wav = fs.readFileSync(output);
      if (!isWav(wav)) continue;
      return { wav, original: false, via, container: label };
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (container === undefined) throw new VoiceLibraryError('invalid_audio', '这个文件读不出来：请确认它是音频文件（mp3、m4a、wav 等）', { format: label });
  throw new VoiceLibraryError('unsupported_format', `这种音频（${label}）转换不了：请换成 mp3、m4a 或 WAV 再导入`, { format: label });
}
