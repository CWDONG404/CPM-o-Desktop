/**
 * voice-library 插件 —— 音色库（设置 › 音色；契约见 @cpmo/protocol voice.ts）。
 *
 * - 用户音色：voices 表（v33）+ <数据根>/voices/<sha256>.wav（统一 16 kHz 单声道 PCM16 WAV）：上传的是原文件字节，
 *   convert.ts 转成 WAV（非 WAV 交 afconvert / ffmpeg）、audio.ts 修剪首尾静音并校验——解码只在服务端，前端不碰 WebAudio 解码；
 *   id = v_ + sha256 前 16 位，同一段声音只存一份（再传一次回已有那条 + duplicate）。
 * - 随包音色：o5-adapter 随包目录（assets）里的 WAV 虚拟列出，id = builtin:<文件名>（就是 init-audio 认的取值）；其中 7 个是
 *   预置音色（presets.ts：名字 / 性别 / 语种 / 来源与许可，ref_minicpm_signature_fix.wav = 「默认 · 温柔女声」），排在最前。不可改名、不可删。
 * - 正在使用的（= o5-adapter.voice 当前值）不能删：删了下一场会话就找不到它。已经开着的会话不受影响（音频在会话开始时已读进内存）。
 * - o5-adapter 开会话时经 resolve(id) 取文件路径；音色名 / 核对对照（findBySha）也从这里取。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Context } from 'cordis';
import {
  VOICE_BUILTIN_PREFIX,
  VOICE_CONFIG_KEY,
  VOICE_CONFIG_NAMESPACE,
  VOICE_UPLOAD_MAX_BYTES,
  VOICE_USER_ID_PATTERN,
  voiceNameSchema,
  type VoiceCheckRequest,
  type VoiceCheckResult,
  type VoiceCreateRequest,
  type VoiceCreateResult,
  type VoiceInfo,
  type VoiceLibraryGateway,
  type VoiceSource,
} from '@cpmo/protocol';
import { VOICES_ROOT } from '../../constants';
import { builtinAudioDir, listBuiltinAudio, parseWav } from '../o5-adapter/init-audio';
import { normalizeVoiceAudio, VoiceLibraryError, type NormalizedVoiceAudio } from './audio';
import { convertToWav, type ConverterTools } from './convert';
import { VOICE_PRESETS, voicePresetOfFile } from './presets';

export { normalizeVoiceAudio, trimRange, voicedSeconds, VoiceLibraryError, type NormalizedVoiceAudio } from './audio';
export { convertToWav, sniffContainer, VOICE_CONVERT_TIMEOUT_MS, type ConverterTools, type ConvertedAudio } from './convert';
export { VOICE_PRESETS, voicePresetOfFile, type VoicePresetEntry } from './presets';

declare module 'cordis' {
  interface Context {
    voiceLibrary: VoiceLibrary;
  }
}


interface VoiceRow {
  id: string;
  name: string;
  source: string;
  sha256: string;
  file: string;
  duration_ms: number;
  bytes: number;
  created_at: number;
  updated_at: number;
}

export interface VoiceLibraryOptions {
  /** 用户音色文件目录（缺省 <数据根>/voices；测试指到临时目录）。 */
  root?: string;
  /** 随包音色目录（缺省 o5-adapter 的 assets）。 */
  builtinDir?: string;
  /** 格式转换工具（测试注入；缺省 /usr/bin/afconvert + PATH 里的 ffmpeg）。 */
  converter?: ConverterTools;
}

const sha256Of = (bytes: Buffer): string => crypto.createHash('sha256').update(bytes).digest('hex');

export class VoiceLibrary {
  readonly root: string;
  private readonly builtinDir: string;
  private readonly converter: ConverterTools;
  /** 随包音色信息缓存（文件随安装包，不会变）。 */
  private builtinCache: VoiceInfo[] | undefined;

  constructor(
    private readonly ctx: Context,
    options: VoiceLibraryOptions = {},
  ) {
    this.root = path.resolve(options.root ?? VOICES_ROOT);
    this.builtinDir = options.builtinDir ?? builtinAudioDir();
    this.converter = options.converter ?? {};
  }

  /** 随包音色：预置音色按清单顺序（默认音色排第一），随包目录里其它 WAV 排在后面（按文件名）。 */
  builtins(): VoiceInfo[] {
    if (this.builtinCache !== undefined) return this.builtinCache;
    const files = listBuiltinAudio(this.builtinDir);
    const ordered = [
      ...VOICE_PRESETS.map((preset) => preset.file).filter((file) => files.includes(file)),
      ...files.filter((file) => voicePresetOfFile(file) === undefined),
    ];
    const voices: VoiceInfo[] = [];
    for (const file of ordered) {
      const id = `${VOICE_BUILTIN_PREFIX}${file}`;
      const preset = voicePresetOfFile(file);
      try {
        const bytes = fs.readFileSync(path.join(this.builtinDir, file));
        const format = parseWav(bytes, file);
        const frames = Math.floor(format.dataBytes / ((format.bitsPerSample / 8) * format.channels));
        voices.push({
          id,
          name: preset?.name ?? file.replace(/\.wav$/i, ''),
          source: 'builtin',
          builtin: true,
          ...(preset !== undefined
            ? {
                preset: {
                  key: preset.key,
                  gender: preset.gender,
                  language: preset.language,
                  isDefault: preset.isDefault,
                  source: preset.source,
                  license: preset.license,
                  ...(preset.sourceUrl !== undefined ? { sourceUrl: preset.sourceUrl } : {}),
                },
              }
            : {}),
          durationSec: Math.round((frames / format.sampleRate) * 10) / 10,
          sha256: sha256Of(bytes),
          createdAt: 0,
          updatedAt: 0,
        });
      } catch {
        // 随包文件坏了：不列（开会话时 init-audio 会如实报错）
      }
    }
    this.builtinCache = voices;
    return voices;
  }

  private rows(): VoiceRow[] {
    return this.ctx.sqlite.db.prepare('SELECT * FROM voices ORDER BY created_at DESC, id').all() as VoiceRow[];
  }

  private row(id: string): VoiceRow | undefined {
    return this.ctx.sqlite.db.prepare('SELECT * FROM voices WHERE id = ?').get(id) as VoiceRow | undefined;
  }

  private infoOf(row: VoiceRow): VoiceInfo {
    return {
      id: row.id,
      name: row.name,
      source: (row.source === 'record' ? 'record' : 'import') satisfies VoiceSource,
      builtin: false,
      durationSec: Math.round(row.duration_ms / 100) / 10,
      sha256: row.sha256,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /** 全部音色：随包在前，其余按创建时间新 → 旧。 */
  list(): VoiceInfo[] {
    return [...this.builtins(), ...this.rows().map((row) => this.infoOf(row))];
  }

  get(id: string): VoiceInfo | undefined {
    if (id.startsWith(VOICE_BUILTIN_PREFIX)) return this.builtins().find((voice) => voice.id === id);
    const row = VOICE_USER_ID_PATTERN.test(id) ? this.row(id) : undefined;
    return row !== undefined ? this.infoOf(row) : undefined;
  }

  /** 按文件 sha256 找音色（核对模型回报的参考音频是谁）。 */
  findBySha(sha256: string): VoiceInfo | undefined {
    const wanted = sha256.trim().toLowerCase();
    if (wanted === '') return undefined;
    const builtin = this.builtins().find((voice) => voice.sha256 === wanted);
    if (builtin !== undefined) return builtin;
    const row = this.ctx.sqlite.db.prepare('SELECT * FROM voices WHERE sha256 = ?').get(wanted) as VoiceRow | undefined;
    return row !== undefined ? this.infoOf(row) : undefined;
  }

  /** 音色文件的本机绝对路径（随包 = assets 里那份；没有这个音色或文件丢了 = undefined）。 */
  filePath(id: string): string | undefined {
    if (id.startsWith(VOICE_BUILTIN_PREFIX)) {
      return this.get(id) !== undefined ? path.join(this.builtinDir, id.slice(VOICE_BUILTIN_PREFIX.length)) : undefined;
    }
    const row = VOICE_USER_ID_PATTERN.test(id) ? this.row(id) : undefined;
    if (row === undefined) return undefined;
    const file = path.resolve(this.root, row.file);
    if (!file.startsWith(this.root + path.sep) || !fs.existsSync(file)) return undefined;
    return file;
  }

  /** 原文件字节（base64）→ 转换 + 修剪 + 校验（不存）。失败抛 VoiceLibraryError。 */
  private async prepare(audio: string, filename: string | undefined): Promise<NormalizedVoiceAudio> {
    const raw = Buffer.from(audio, 'base64');
    if (raw.length === 0) throw new VoiceLibraryError('invalid_audio', '没有收到音频数据：请重新导入或录一段');
    if (raw.length > VOICE_UPLOAD_MAX_BYTES) {
      throw new VoiceLibraryError('too_large', `音频太大（${(raw.length / 1024 / 1024).toFixed(1)} MB）：截一段 6–10 秒的人声就够了`, { bytes: raw.length });
    }
    const converted = await convertToWav(raw, filename, this.converter);
    return normalizeVoiceAudio(converted.wav);
  }

  /** 预检：导入 / 录音「先试听再保存」时看时长与能不能用（不存）。 */
  async check(request: VoiceCheckRequest): Promise<VoiceCheckResult> {
    const audio = await this.prepare(request.audio, request.filename);
    return { durationSec: audio.durationSec, voicedSec: audio.voicedSec, trimmedSec: audio.trimmedSec, sourceFormat: audio.sourceFormat };
  }

  async create(request: VoiceCreateRequest): Promise<VoiceCreateResult> {
    const name = this.checkName(request.name);
    const audio = await this.prepare(request.audio, request.filename);
    const sha256 = sha256Of(audio.wav);
    const file = `${sha256}.wav`;
    const existing = this.findBySha(sha256);
    if (existing?.builtin === true) return { voice: existing, duplicate: true };
    // 已有的那条文件丢了（手动清过目录）顺手补回
    this.writeFile(file, audio.wav);
    if (existing !== undefined) return { voice: existing, duplicate: true };
    const now = Date.now();
    const id = `v_${sha256.slice(0, 16)}`;
    this.ctx.sqlite.db
      .prepare(
        `INSERT INTO voices (id, name, source, sha256, file, duration_ms, bytes, created_at, updated_at)
         VALUES (@id, @name, @source, @sha256, @file, @durationMs, @bytes, @now, @now)`,
      )
      .run({ id, name, source: request.source, sha256, file, durationMs: Math.round(audio.durationSec * 1000), bytes: audio.wav.length, now });
    return { voice: this.get(id)!, duplicate: false };
  }

  rename(id: string, name: string): VoiceInfo {
    if (id.startsWith(VOICE_BUILTIN_PREFIX)) throw new VoiceLibraryError('builtin', '随包的音色不能改名');
    const checked = this.checkName(name);
    const row = this.requireRow(id);
    this.ctx.sqlite.db.prepare('UPDATE voices SET name = ?, updated_at = ? WHERE id = ?').run(checked, Date.now(), row.id);
    return this.get(row.id)!;
  }

  remove(id: string): void {
    if (id.startsWith(VOICE_BUILTIN_PREFIX)) throw new VoiceLibraryError('builtin', '随包的音色不能删除');
    const row = this.requireRow(id);
    const selected = String(this.ctx.configCenter.get(VOICE_CONFIG_NAMESPACE, VOICE_CONFIG_KEY, '')).trim();
    if (selected === row.id) throw new VoiceLibraryError('in_use', `「${row.name}」正在使用：先选别的音色再删`);
    this.ctx.sqlite.db.prepare('DELETE FROM voices WHERE id = ?').run(row.id);
    // 同一个文件不会被别的行引用（sha256 唯一）
    fs.rmSync(path.resolve(this.root, row.file), { force: true });
  }

  private requireRow(id: string): VoiceRow {
    const row = VOICE_USER_ID_PATTERN.test(id) ? this.row(id) : undefined;
    if (row === undefined) throw new VoiceLibraryError('not_found', '音色库里没有这个音色（可能已经删了）');
    return row;
  }

  private checkName(name: string): string {
    const parsed = voiceNameSchema.safeParse(name);
    if (!parsed.success) throw new VoiceLibraryError('bad_name', '名字不能为空，也不能超过 40 个字');
    return parsed.data;
  }

  /** 原子写（临时文件 + rename）；同名文件已在且内容相同就不写。 */
  private writeFile(file: string, bytes: Buffer): void {
    const target = path.join(this.root, file);
    if (fs.existsSync(target) && fs.statSync(target).size === bytes.length) return;
    fs.mkdirSync(this.root, { recursive: true });
    const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temp, bytes);
    fs.renameSync(temp, target);
  }
}

/** admin-server /voices 路由网关。 */
export function createVoiceLibraryGateway(library: VoiceLibrary | undefined): VoiceLibraryGateway | undefined {
  if (library === undefined) return undefined;
  return {
    list: () => library.list(),
    create: (request) => library.create(request),
    check: (request) => library.check(request),
    rename: (id, name) => library.rename(id, name),
    remove: (id) => library.remove(id),
    audioFile: (id) => library.filePath(id),
  };
}

export const name = 'voice-library';
export const inject = ['sqlite', 'configCenter'];

export function apply(ctx: Context, options: VoiceLibraryOptions = {}): void {
  ctx.provide('voiceLibrary', new VoiceLibrary(ctx, options));
}
