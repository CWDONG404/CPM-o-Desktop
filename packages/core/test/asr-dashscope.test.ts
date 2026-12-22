/**
 * DashScope ASR 通道单测：REST 端点规整与 output.text 解析；Fun-ASR WS 地址推导；
 * WS 协议往返（假 socket：run-task → task-started → PCM 帧 → finish-task → result-generated → task-finished）；
 * EmptyAudio 视为空转写。
 */
import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  EmptyTranscriptError,
  normalizeDashscopeRestEndpoint,
  normalizeDashscopeWsEndpoint,
  resolveDashscopeWsUrl,
  transcribeDashscopeRest,
  transcribeDashscopeWs,
  wavPcmData,
} from '../src/plugins/asr/dashscope';

const base = { baseUrl: '', wsUrl: '', workspaceId: '', region: 'cn', model: 'fun-asr-realtime', apiKey: 'k', timeoutMs: 2_000 };

describe('端点规整', () => {
  it('REST：compatible-mode/v1 与 api/v1 都补 generation 路径', () => {
    expect(normalizeDashscopeRestEndpoint('https://dashscope.aliyuncs.com/compatible-mode/v1/')).toBe('https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation');
    expect(normalizeDashscopeRestEndpoint('https://dashscope.aliyuncs.com/api/v1')).toBe('https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation');
  });
  it('WS：https→wss、已知 HTTP 路径剥掉、裸主机补固定路径、自定义路径原样', () => {
    expect(normalizeDashscopeWsEndpoint('https://dashscope.aliyuncs.com/compatible-mode/v1')).toBe('wss://dashscope.aliyuncs.com/api-ws/v1/inference');
    expect(normalizeDashscopeWsEndpoint('https://proxy.example.com/custom/path')).toBe('wss://proxy.example.com/custom/path');
  });
  it('WS 地址推导：显式 > ws 基地址 > workspace 主机 > HTTP 改写 > 缺省', () => {
    expect(resolveDashscopeWsUrl({ ...base, wsUrl: 'wss://x/y/' })).toBe('wss://x/y');
    expect(resolveDashscopeWsUrl({ ...base, workspaceId: 'llm-abc' })).toBe('wss://llm-abc.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference');
    expect(resolveDashscopeWsUrl({ ...base, baseUrl: 'https://llm-xyz.maas.aliyuncs.com/compatible-mode/v1' })).toBe('wss://llm-xyz.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference');
    expect(resolveDashscopeWsUrl({ ...base, region: 'intl' })).toBe('wss://dashscope-intl.aliyuncs.com/api-ws/v1/inference');
  });
  it('wavPcmData 剥 RIFF 头', () => {
    const header = Buffer.alloc(44);
    header.write('RIFF', 0);
    header.write('WAVE', 8);
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16);
    header.write('data', 36);
    header.writeUInt32LE(4, 40);
    const wav = Buffer.concat([header, Buffer.from([1, 2, 3, 4])]);
    expect([...wavPcmData(new Uint8Array(wav))]).toEqual([1, 2, 3, 4]);
  });
});

describe('REST 通道', () => {
  it('取 output.text；空文本抛 EmptyTranscriptError', async () => {
    const fetchImpl = (async (url: string, init: RequestInit) => {
      expect(String(url)).toContain('/multimodal-generation/generation');
      const body = JSON.parse(String(init.body)) as { model: string; input: { messages: Array<{ content: Array<{ input_audio: { data: string } }> }> } };
      expect(body.model).toBe('qwen-audio-asr');
      expect(body.input.messages[0]?.content[0]?.input_audio.data.startsWith('data:audio/wav;base64,')).toBe(true);
      return new Response(JSON.stringify({ output: { text: ' 你好 ' } }), { status: 200 });
    }) as unknown as typeof fetch;
    expect(await transcribeDashscopeRest(new Uint8Array([1, 2]), { ...base, baseUrl: 'https://dashscope.aliyuncs.com/api/v1', model: 'qwen-audio-asr' }, fetchImpl)).toBe('你好');
    const empty = (async () => new Response(JSON.stringify({ output: { text: '' } }))) as unknown as typeof fetch;
    await expect(transcribeDashscopeRest(new Uint8Array([1]), { ...base, baseUrl: 'https://d/api/v1' }, empty)).rejects.toBeInstanceOf(EmptyTranscriptError);
  });
});

/** 假 WS：记录发出的帧，按协议回事件。 */
class FakeSocket extends EventEmitter {
  sent: unknown[] = [];
  binaryBytes = 0;
  constructor(private readonly script: 'ok' | 'empty') {
    super();
    setImmediate(() => this.emit('open'));
  }
  send(data: unknown): void {
    if (typeof data === 'string') {
      const frame = JSON.parse(data) as { header: { action: string } };
      this.sent.push(frame);
      if (frame.header.action === 'run-task') this.emit('message', JSON.stringify({ header: { event: 'task-started' } }));
      if (frame.header.action === 'finish-task') {
        if (this.script === 'empty') {
          this.emit('message', JSON.stringify({ header: { event: 'task-failed', error_code: 'EmptyAudio', error_message: 'no speech' } }));
          return;
        }
        this.emit('message', JSON.stringify({ payload: { output: { sentence: { heartbeat: true } } }, header: { event: 'result-generated' } }));
        this.emit('message', JSON.stringify({ header: { event: 'result-generated' }, payload: { output: { sentence: { text: '今天天气', sentence_end: false } } } }));
        this.emit('message', JSON.stringify({ header: { event: 'result-generated' }, payload: { output: { sentence: { text: '今天天气不错。', sentence_end: true } } } }));
        this.emit('message', JSON.stringify({ header: { event: 'result-generated' }, payload: { output: { sentence: { text: '出去走走', sentence_end: false } } } }));
        this.emit('message', JSON.stringify({ header: { event: 'task-finished' } }));
      }
    } else {
      this.binaryBytes += (data as Uint8Array).length;
    }
  }
  close(): void {}
}

describe('Fun-ASR WS 通道', () => {
  it('run-task → PCM 100ms 帧 → finish-task → 收句拼接', async () => {
    let socket: FakeSocket | undefined;
    const pcm = new Uint8Array(7_000);
    const text = await transcribeDashscopeWs(pcm, { ...base, workspaceId: 'ws1' }, (url, headers) => {
      expect(url).toBe('wss://ws1.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference');
      expect(headers['X-DashScope-WorkSpace']).toBe('ws1');
      socket = new FakeSocket('ok');
      return socket as unknown as import('ws');
    });
    expect(text).toBe('今天天气不错。 出去走走');
    expect(socket?.binaryBytes).toBe(7_000);
    expect((socket?.sent as Array<{ header: { action: string } }>).map((frame) => frame.header.action)).toEqual(['run-task', 'finish-task']);
  });
  it('EmptyAudio → EmptyTranscriptError', async () => {
    await expect(transcribeDashscopeWs(new Uint8Array(100), base, () => new FakeSocket('empty') as unknown as import('ws'))).rejects.toBeInstanceOf(EmptyTranscriptError);
  });
});
