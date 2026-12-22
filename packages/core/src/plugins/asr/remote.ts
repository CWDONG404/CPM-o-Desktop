/**
 * 外部服务转写（asr.provider=remote）：按 remoteProvider 走 OpenAI-compatible POST /audio/transcriptions、
 * 阿里云 DashScope 两条通道（dashscope.ts），或自定义 HTTP 协议（custom-http）。
 * 行为与拆分前的 asr 插件一致。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AsrRemoteProvider } from '@cpmo/protocol';
import { ASR_TIMEOUT_MS } from '../../constants';
import { EmptyTranscriptError, transcribeDashscopeRest, transcribeDashscopeWs } from './dashscope';

export interface RemoteAsrConfig {
  remoteProvider: AsrRemoteProvider;
  endpoint: string;
  model: string;
  language: string;
  wsUrl: string;
  workspaceId: string;
  region: string;
}

/** WAV 文件 → 文字（空串 = 无可识别语音、不算故障）。未配端点 / Key、网络失败均抛错。 */
export async function transcribeRemote(wavPath: string, config: RemoteAsrConfig, apiKey: string | undefined, fetchImpl: typeof fetch): Promise<string> {
  const { endpoint, model, language, remoteProvider } = config;
  if (remoteProvider === 'dashscope' || remoteProvider === 'dashscope-ws') {
    if (apiKey === undefined || apiKey === '') throw new Error('asr.apiKey 未配置（DashScope 需要 API Key；配置页「语音转写」或环境变量 ASR_API_KEY）');
    if (remoteProvider === 'dashscope' && endpoint.trim() === '') throw new Error('asr.endpoint 未配置（dashscope 需要百炼基地址，如 https://dashscope.aliyuncs.com/api/v1）');
    const options = { baseUrl: endpoint, wsUrl: config.wsUrl, workspaceId: config.workspaceId, region: config.region, model, apiKey, timeoutMs: ASR_TIMEOUT_MS };
    const wav = new Uint8Array(await fs.promises.readFile(wavPath));
    try {
      return remoteProvider === 'dashscope' ? await transcribeDashscopeRest(wav, options, fetchImpl) : await transcribeDashscopeWs(wav, options);
    } catch (error) {
      if (error instanceof EmptyTranscriptError) return ''; // 无可识别语音：空串，不算故障
      throw error;
    }
  }
  if (remoteProvider === 'custom-http') {
    // 自定义 HTTP 转写：POST {endpoint}/api/v1/asr/transcriptions，multipart 字段 audio，
    // 响应 {code: 0, msg?, data: {text}}；Key 用配置页 asr.apiKey 或环境变量 ASR_API_KEY。
    if (apiKey === undefined || apiKey === '') throw new Error('asr.apiKey 未配置（custom-http 需要 API Key；环境变量 ASR_API_KEY）');
    if (endpoint.trim() === '') throw new Error('asr.endpoint 未配置（custom-http 需要基地址）');
    const form = new FormData();
    form.append('audio', new Blob([new Uint8Array(await fs.promises.readFile(wavPath))], { type: 'audio/wav' }), path.basename(wavPath));
    const response = await fetchImpl(`${endpoint.replace(/\/$/, '')}/api/v1/asr/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      signal: AbortSignal.timeout(ASR_TIMEOUT_MS),
    });
    const raw = await response.text();
    if (!response.ok) throw new Error(`asr HTTP ${response.status}: ${raw.slice(0, 160)}`);
    let text = '';
    try {
      const body = JSON.parse(raw) as { code?: unknown; data?: { text?: unknown } } | null;
      if (body?.code !== 0) throw new Error(`asr 业务错误 code=${String(body?.code)}：${raw.slice(0, 120)}`);
      text = typeof body?.data?.text === 'string' ? body.data.text : '';
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error(`asr 响应非 JSON：${raw.slice(0, 120)}`);
      throw error;
    }
    return text.trim();
  }
  if (endpoint.trim() === '') throw new Error('asr.endpoint 未配置（配置页「语音转写」填入转写端点）');
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(await fs.promises.readFile(wavPath))], { type: 'audio/wav' }), path.basename(wavPath));
  form.append('model', model);
  if (language.trim() !== '') form.append('language', language.trim());
  const response = await fetchImpl(`${endpoint.replace(/\/$/, '')}/audio/transcriptions`, {
    method: 'POST',
    ...(apiKey !== undefined ? { headers: { Authorization: `Bearer ${apiKey}` } } : {}),
    body: form,
    signal: AbortSignal.timeout(ASR_TIMEOUT_MS),
  });
  const raw = await response.text();
  if (!response.ok) throw new Error(`asr HTTP ${response.status}: ${raw.slice(0, 160)}`);
  let text = '';
  try {
    const body = JSON.parse(raw) as { text?: unknown };
    text = typeof body.text === 'string' ? body.text : '';
  } catch {
    throw new Error(`asr 响应非 JSON：${raw.slice(0, 120)}`);
  }
  return text.trim();
}
