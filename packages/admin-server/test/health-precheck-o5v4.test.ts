/**
 * 体检 o5-adapter 项 × 参考音频：
 * - v5：音色由端点选择，不要求或读取本机参考音频。
 * - v4：两个音频键 = 本机文件（builtin: / 绝对路径），用 core 的 init-audio 真读一遍——builtin 存在、文件存在且是 WAV 才 ok；
 *   generate_audio 开着而 TTS Prompt 为空 / 文件不存在 / 不是 WAV → fail，action 落到对应字段，原因可操作；
 * - v3：填了 builtin:（v3 要部署服务器路径）→ fail；原有 v3 口径（缺 TTS Prompt = warn）不变。
 * 依赖 core 已构建（dist/plugins/o5-adapter/init-audio.js + assets/），与 e2e 同前提。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { ConfigFieldDescriptor, ConfigGateway, ConfigNamespaceDescriptor } from '@cpmo/protocol';
import { runPrecheck, type HealthPrecheckItem, type PrecheckLang } from '../src/routes-health';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-precheck-o5v4-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const BUILTIN = 'builtin:ref_minicpm_signature_fix.wav';
const WS = 'wss://realtime.example.com:7029/e/demo-endpoint/v1/realtime?mode=audio';

function gateway(values: Record<string, unknown>): ConfigGateway {
  const fields: ConfigFieldDescriptor[] = Object.entries(values).map(([key, value]) => ({
    key,
    kind: typeof value === 'boolean' ? 'boolean' : 'string',
    defaultValue: value,
    value,
    uiHint: { label: key, tier: 'common' },
  }));
  const all: ConfigNamespaceDescriptor[] = [{ namespace: 'o5-adapter', label: 'o5-adapter', version: 1, fields }];
  return { describeAll: () => all, describe: (namespace: string) => all.find((entry) => entry.namespace === namespace) } as unknown as ConfigGateway;
}

function o5Item(values: Record<string, unknown>, lang: PrecheckLang = 'zh'): HealthPrecheckItem {
  const items = runPrecheck(
    { config: gateway({ backendWsUrl: WS, generateAudio: true, systemRefAudioPath: '', ttsPromptAudioPath: '', ...values }), env: {}, dbFile: path.join(tmp, 'harness.db'), dataDir: tmp },
    lang,
  );
  const item = items.find((entry) => entry.key === 'o5-adapter');
  if (item === undefined) throw new Error('missing o5-adapter item');
  return item;
}

/** 最小 WAV（PCM16 单声道）。 */
function wav(sampleRate: number, samples: number): Buffer {
  const data = Buffer.alloc(samples * 2);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8, 'ascii');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(sampleRate, 24);
  head.writeUInt32LE(sampleRate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36, 'ascii');
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

describe('体检 · semantic-v5 模型音色', () => {
  it('开启生成音频且未选音色、未填 TTS Prompt 时就绪，显示实际协议', () => {
    const item = o5Item({ dialect: 'semantic-v5', refAudioLang: 'zh' });
    expect(item).toMatchObject({ status: 'ok', detail: `端点 ${WS}（方言 semantic-v5）`, action: { href: '/settings?ns=o5-adapter' } });
  });

  it('忽略旧协议遗留的不可用音色和参考音频，但仍要求端点', () => {
    const values = { dialect: 'semantic-v5', voice: 'builtin:missing.wav', systemRefAudioPath: '/missing.wav', ttsPromptAudioPath: '/missing.wav' };
    expect(o5Item(values, 'en')).toMatchObject({ status: 'ok', detail: `Endpoint ${WS} (dialect semantic-v5)` });
    expect(o5Item({ ...values, backendWsUrl: '' })).toMatchObject({ status: 'fail', action: { href: '/settings?ns=o5-adapter&field=backendWsUrl' } });
  });
});

describe('体检 · semantic-v4 参考音频', () => {
  it('两个键都填 builtin：ok，摘要带随包文件与时长（同一文件只列一次）', () => {
    const item = o5Item({ dialect: 'semantic-v4', systemRefAudioPath: BUILTIN, ttsPromptAudioPath: BUILTIN });
    expect(item.status).toBe('ok');
    expect(item.detail).toBe(`端点 ${WS}（方言 semantic-v4）；参考音频 ${BUILTIN}（6.0 秒）`);
    expect(item.action?.href).toBe('/settings?ns=o5-adapter');
  });

  it('生成音频但 TTS Prompt 为空：fail，指路 builtin:，落到 ttsPromptAudioPath；关掉生成音频则 ok', () => {
    const item = o5Item({ dialect: 'semantic-v4' });
    expect(item.status).toBe('fail');
    expect(item.detail).toContain(BUILTIN);
    expect(item.action).toEqual({ label: '去补 TTS Prompt 音频', href: '/settings?ns=o5-adapter&field=ttsPromptAudioPath' });
    expect(o5Item({ dialect: 'semantic-v4', generateAudio: false }).status).toBe('ok');
    expect(o5Item({ dialect: 'semantic-v4' }, 'en').detail).toMatch(/generate_audio is on but no TTS prompt audio is set .*builtin:ref_minicpm_signature_fix\.wav/);
  });

  it('本机文件不存在 / 不是 WAV / 随包文件名写错：fail，原因带配置键名，落到对应字段', () => {
    const missing = o5Item({ dialect: 'semantic-v4', ttsPromptAudioPath: path.join(tmp, 'missing.wav') });
    expect(missing.status).toBe('fail');
    expect(missing.detail).toContain('TTS Prompt 音频（o5-adapter.ttsPromptAudioPath）找不到本机文件');
    expect(missing.action).toEqual({ label: '去改参考音频', href: '/settings?ns=o5-adapter&field=ttsPromptAudioPath' });
    const text = path.join(tmp, 'notes.wav');
    fs.writeFileSync(text, 'not a wav');
    const notWav = o5Item({ dialect: 'semantic-v4', systemRefAudioPath: text, ttsPromptAudioPath: BUILTIN });
    expect(notWav.status).toBe('fail');
    expect(notWav.detail).toContain('不是 WAV 文件');
    expect(notWav.action?.href).toBe('/settings?ns=o5-adapter&field=systemRefAudioPath');
    const typo = o5Item({ dialect: 'semantic-v4', ttsPromptAudioPath: 'builtin:ref06.wav' });
    expect(typo.detail).toMatch(/随包音频 builtin:ref06\.wav 不存在：可用的随包音频有 .*builtin:ref_minicpm_signature_fix\.wav/);
  });

  it('本机 48k WAV：ok，摘要说明上传前会转换', () => {
    const file = path.join(tmp, 'ref48k.wav');
    fs.writeFileSync(file, wav(48_000, 48_000 * 2));
    const item = o5Item({ dialect: 'semantic-v4', systemRefAudioPath: file, ttsPromptAudioPath: file });
    expect(item.status).toBe('ok');
    expect(item.detail).toContain(`${file}（2.0 秒，上传前转成 16 kHz 单声道 PCM16）`);
  });
});

describe('体检 · semantic-v3 参考音频', () => {
  it('填了 builtin:：fail（v3 要部署服务器路径），落到对应字段；中英文都有', () => {
    const item = o5Item({ dialect: 'semantic-v3', ttsPromptAudioPath: BUILTIN });
    expect(item.status).toBe('fail');
    expect(item.detail).toContain('semantic-v3 需要部署服务器上的路径：o5-adapter.ttsPromptAudioPath 填的是 builtin:ref_minicpm_signature_fix.wav');
    expect(item.action).toEqual({ label: '去改参考音频', href: '/settings?ns=o5-adapter&field=ttsPromptAudioPath' });
    const en = o5Item({ dialect: '', systemRefAudioPath: BUILTIN, ttsPromptAudioPath: '/srv/ref06.wav' }, 'en');
    expect(en.status).toBe('fail');
    expect(en.detail).toContain('semantic-v3 needs a path on the model server: o5-adapter.systemRefAudioPath');
  });

  it('原有口径不变：部署服务器路径 ok（不读本机文件）；缺 TTS Prompt = warn', () => {
    expect(o5Item({ dialect: 'semantic-v3', systemRefAudioPath: '/srv/ref06.wav', ttsPromptAudioPath: '/srv/ref06.wav' })).toMatchObject({
      status: 'ok',
      detail: `端点 ${WS}（方言 semantic-v3）`,
    });
    expect(o5Item({ dialect: 'semantic-v3' }).status).toBe('warn');
    // 生成音频关着：TTS Prompt 不发也不查（填了 builtin: 也不报）
    expect(o5Item({ dialect: 'semantic-v3', generateAudio: false, ttsPromptAudioPath: BUILTIN }).status).toBe('ok');
  });
});
