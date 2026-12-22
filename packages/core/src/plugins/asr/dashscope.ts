/**
 * 阿里云 DashScope ASR 两条通道（照 Go 版 agent-service 的 internal/asr 翻译）：
 * - dashscope（REST）：multimodal-generation/generation，wav 走 data URI，output.text；
 * - dashscope-ws（Fun-ASR realtime）：api-ws/v1/inference，run-task(duplex) → 100ms PCM 二进制帧
 *   → finish-task → result-generated(sentence_end 收句) … task-finished；task-failed=EmptyAudio 视为空转写。
 * 端点规整与 URL 推导（MaaS workspace 主机 / 粘贴的 HTTP 路径改写 / 缺省 DashScope 网关）同 Go 版。
 */
import WebSocket from 'ws';
import { randomUUID } from 'node:crypto';

export const DASHSCOPE_GENERATION_PATH = '/api/v1/services/aigc/multimodal-generation/generation';
export const DASHSCOPE_WS_PATH = '/api-ws/v1/inference';
const DEFAULT_WS_URL_CN = `wss://dashscope.aliyuncs.com${DASHSCOPE_WS_PATH}`;
const DEFAULT_WS_URL_INTL = `wss://dashscope-intl.aliyuncs.com${DASHSCOPE_WS_PATH}`;
/** 100ms mono PCM16 @16k（backend DEFAULT_CHUNK_BYTES）。 */
const PCM_CHUNK_BYTES = 3_200;
const EMPTY_AUDIO_CODE = 'emptyaudio';
const WAV_HEADER_BYTES = 44;

export interface DashscopeAsrOptions {
  baseUrl: string;
  wsUrl: string;
  workspaceId: string;
  region: string;
  model: string;
  apiKey: string;
  timeoutMs: number;
}

/** 空转写（无可识别语音）——调用方按空串处理，不算故障。 */
export class EmptyTranscriptError extends Error {
  constructor(detail = 'transcript empty') {
    super(detail);
    this.name = 'EmptyTranscriptError';
  }
}

/** REST 端点规整：接受粘贴的 compatible-mode/v1 或 api/v1 基地址，补 generation 路径。 */
export function normalizeDashscopeRestEndpoint(baseUrl: string): string {
  let url = baseUrl.trim().replace(/\/+$/, '');
  if (url.endsWith(DASHSCOPE_GENERATION_PATH)) return url;
  for (const suffix of ['/compatible-mode/v1', '/api/v1']) {
    if (url.endsWith(suffix)) {
      url = url.slice(0, -suffix.length);
      break;
    }
  }
  return `${url}${DASHSCOPE_GENERATION_PATH}`;
}

/** 粘贴的 HTTP 地址 → 实时推理 WS 地址（https→wss；已知 HTTP 路径剥掉；裸主机补固定路径；自定义路径原样）。 */
export function normalizeDashscopeWsEndpoint(baseUrl: string): string {
  const raw = baseUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return raw;
  }
  if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
  else if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
  let pathname = parsed.pathname.replace(/\/+$/, '');
  if (pathname.endsWith(DASHSCOPE_WS_PATH)) {
    parsed.pathname = pathname;
    return parsed.toString();
  }
  for (const suffix of [
    '/compatible-mode/v1/services/aigc/multimodal-generation/generation',
    DASHSCOPE_GENERATION_PATH,
    '/audio/transcriptions',
    '/chat/completions',
    '/compatible-mode/v1',
    '/api/v1',
    '/v1',
  ]) {
    if (pathname.endsWith(suffix)) {
      pathname = pathname.slice(0, -suffix.length);
      break;
    }
  }
  parsed.pathname = pathname === '' ? DASHSCOPE_WS_PATH : pathname;
  return parsed.toString();
}

function deriveMaasWorkspace(baseUrl: string): string {
  try {
    const host = new URL(baseUrl.trim()).hostname;
    if (host.endsWith('.maas.aliyuncs.com')) return host.split('.')[0] ?? '';
  } catch {
    // 非 URL
  }
  return '';
}

function isIntlRegion(region: string): boolean {
  return ['intl', 'singapore', 'ap-southeast-1', 'sg'].includes(region.trim().toLowerCase());
}

/** WS 地址推导：显式 wsUrl → ws(s) 基地址 → MaaS workspace 主机 → 粘贴 HTTP 改写 → DashScope 缺省。 */
export function resolveDashscopeWsUrl(options: Pick<DashscopeAsrOptions, 'baseUrl' | 'wsUrl' | 'workspaceId' | 'region'>): string {
  const ws = options.wsUrl.trim();
  if (ws !== '') return ws.replace(/\/+$/, '');
  const base = options.baseUrl.trim();
  if (/^wss?:\/\//i.test(base)) return base.replace(/\/+$/, '');
  const workspace = options.workspaceId.trim() !== '' ? options.workspaceId.trim() : deriveMaasWorkspace(base);
  if (workspace !== '') {
    return isIntlRegion(options.region)
      ? `wss://${workspace}.ap-southeast-1.maas.aliyuncs.com${DASHSCOPE_WS_PATH}`
      : `wss://${workspace}.cn-beijing.maas.aliyuncs.com${DASHSCOPE_WS_PATH}`;
  }
  if (base !== '') return normalizeDashscopeWsEndpoint(base);
  return isIntlRegion(options.region) ? DEFAULT_WS_URL_INTL : DEFAULT_WS_URL_CN;
}

function dashscopeHeaders(options: Pick<DashscopeAsrOptions, 'apiKey' | 'workspaceId' | 'baseUrl'>): Record<string, string> {
  const headers: Record<string, string> = { Authorization: `bearer ${options.apiKey.trim()}` };
  const workspace = options.workspaceId.trim() !== '' ? options.workspaceId.trim() : deriveMaasWorkspace(options.baseUrl);
  if (workspace !== '') headers['X-DashScope-WorkSpace'] = workspace;
  return headers;
}

/** WAV → PCM 数据段（RIFF 44 字节头；找不到 data chunk 时按 44 字节头剥）。 */
export function wavPcmData(wav: Uint8Array): Uint8Array {
  if (wav.length >= 12 && String.fromCharCode(...wav.subarray(0, 4)) === 'RIFF') {
    let offset = 12;
    while (offset + 8 <= wav.length) {
      const id = String.fromCharCode(...wav.subarray(offset, offset + 4));
      const size = new DataView(wav.buffer, wav.byteOffset + offset + 4, 4).getUint32(0, true);
      if (id === 'data') return wav.subarray(offset + 8, Math.min(wav.length, offset + 8 + size));
      offset += 8 + size + (size % 2);
    }
    return wav.subarray(Math.min(WAV_HEADER_BYTES, wav.length));
  }
  return wav;
}

/** REST：multimodal-generation，wav data URI，取 output.text。 */
export async function transcribeDashscopeRest(wav: Uint8Array, options: DashscopeAsrOptions, fetchImpl: typeof fetch): Promise<string> {
  const payload = {
    model: options.model,
    input: {
      messages: [
        { role: 'user', content: [{ type: 'input_audio', input_audio: { data: `data:audio/wav;base64,${Buffer.from(wav).toString('base64')}` } }] },
      ],
    },
    parameters: { format: 'wav', sample_rate: '16000' },
  };
  const response = await fetchImpl(normalizeDashscopeRestEndpoint(options.baseUrl), {
    method: 'POST',
    headers: { ...dashscopeHeaders(options), Authorization: `Bearer ${options.apiKey.trim()}`, 'Content-Type': 'application/json', 'X-DashScope-SSE': 'disable' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(options.timeoutMs),
  });
  const raw = await response.text();
  if (!response.ok) throw new Error(`asr(dashscope) HTTP ${response.status}: ${raw.slice(0, 160)}`);
  let text = '';
  try {
    const body = JSON.parse(raw) as { output?: { text?: unknown } };
    text = typeof body.output?.text === 'string' ? body.output.text : '';
  } catch {
    throw new Error(`asr(dashscope) 响应非 JSON：${raw.slice(0, 120)}`);
  }
  if (text.trim() === '') throw new EmptyTranscriptError();
  return text.trim();
}

interface DashscopeWsEvent {
  header?: { event?: string; error_code?: string; error_message?: string };
  payload?: { output?: { sentence?: { text?: string; sentence_end?: boolean; heartbeat?: boolean } } };
}

function joinSentences(finals: string[], latest: string): string {
  return [...finals, latest].map((item) => item.trim()).filter((item) => item !== '').join(' ').trim();
}

/** Fun-ASR realtime WS：一次性把整段 PCM 按 100ms 帧推完 → finish-task → 收 sentence 至 task-finished。 */
export function transcribeDashscopeWs(wav: Uint8Array, options: DashscopeAsrOptions, wsFactory: (url: string, headers: Record<string, string>) => WebSocket = (url, headers) => new WebSocket(url, { headers })): Promise<string> {
  const pcm = wavPcmData(wav);
  const url = resolveDashscopeWsUrl(options);
  const taskId = randomUUID();
  return new Promise((resolve, reject) => {
    const socket = wsFactory(url, dashscopeHeaders(options));
    const finals: string[] = [];
    let latest = '';
    let settled = false;
    const timer = setTimeout(() => finish(new Error(`asr(dashscope-ws) 超时（${options.timeoutMs}ms）`)), options.timeoutMs);
    timer.unref?.();
    const finish = (error: Error | null, text?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // 已关闭
      }
      if (error !== null) reject(error);
      else resolve(text ?? '');
    };
    const send = (frame: unknown): void => socket.send(JSON.stringify(frame));
    socket.on('open', () => {
      send({
        header: { action: 'run-task', task_id: taskId, streaming: 'duplex' },
        payload: { task_group: 'audio', task: 'asr', function: 'recognition', model: options.model, parameters: { format: 'pcm', sample_rate: 16_000 }, input: {} },
      });
    });
    socket.on('message', (data) => {
      let event: DashscopeWsEvent;
      try {
        event = JSON.parse(String(data)) as DashscopeWsEvent;
      } catch {
        finish(new Error('asr(dashscope-ws) 响应非 JSON'));
        return;
      }
      const kind = event.header?.event ?? '';
      if (kind === 'task-failed') {
        const code = event.header?.error_code ?? '';
        const failure = new Error(`asr(dashscope-ws) task failed (${code}): ${event.header?.error_message ?? ''}`);
        finish(code.trim().toLowerCase() === EMPTY_AUDIO_CODE ? new EmptyTranscriptError(failure.message) : failure);
        return;
      }
      if (kind === 'task-started') {
        for (let offset = 0; offset < pcm.length; offset += PCM_CHUNK_BYTES) {
          socket.send(pcm.subarray(offset, Math.min(offset + PCM_CHUNK_BYTES, pcm.length)));
        }
        send({ header: { action: 'finish-task', task_id: taskId, streaming: 'duplex' }, payload: { input: {} } });
        return;
      }
      if (kind === 'result-generated') {
        const sentence = event.payload?.output?.sentence;
        if (sentence?.heartbeat === true) return;
        const text = (sentence?.text ?? '').trim();
        if (text === '') return;
        latest = text;
        if (sentence?.sentence_end === true) {
          finals.push(text);
          latest = '';
        }
        return;
      }
      if (kind === 'task-finished') {
        const text = joinSentences(finals, latest);
        if (text === '') finish(new EmptyTranscriptError());
        else finish(null, text);
      }
    });
    socket.on('error', (error) => finish(new Error(`asr(dashscope-ws) 连接失败：${String(error)}`)));
    socket.on('close', () => finish(new Error('asr(dashscope-ws) 连接在任务完成前关闭')));
  });
}
