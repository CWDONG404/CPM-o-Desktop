/**
 * 「模型与端点」已保存列表（o5-adapter.savedEndpoints / brain.savedModels）走 HTTP 的口径（真实整栈 startServer，临时库）：
 * - PUT /config/:namespace { values: { savedEndpoints | savedModels: [...] } } 合法数组 200，整数组覆盖写入；
 * - GET /config/o5-adapter / GET /config/registry：kind=json 且原样回明文（前端靠它完成「使用」）；
 * - GET /config/export：每条的 backendToken / apiKey 抹为空串、其它字段原样，$redacted 记位置，原文不出现在响应任何位置；
 * - 条目缺 id / label / 非数组 → 400（msg 带 `savedEndpoints.<下标>.<字段>` 路径），原值不动。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { CONFIG_EXPORT_FILENAME } from '@cpmo/protocol';
import type { ConfigNamespaceDescriptor, SavedBrainModel, SavedVoiceEndpoint } from '@cpmo/protocol';
import { startServer, type StartedServer } from '../src/index';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmh-cfg-export-'));
const ENV_KEYS = ['CPM_DATA_DIR', 'CPM_DB_FILE'] as const;
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
process.env.CPM_DATA_DIR = path.join(ROOT, 'data');
process.env.CPM_DB_FILE = path.join(ROOT, 'data', 'harness.db');
fs.mkdirSync(process.env.CPM_DATA_DIR, { recursive: true });

const stacks: StartedServer[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) await stack.close();
});

afterAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function startStack(): Promise<string> {
  const caseDir = fs.mkdtempSync(path.join(ROOT, 'case-'));
  const configFile = path.join(caseDir, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({ brain: { warmupEnabled: false }, perception: { enabled: false } }, null, 2));
  const stack = await startServer({
    port: 0,
    host: '127.0.0.1',
    guard: false,
    appOptions: { dbPath: path.join(caseDir, 'harness.db'), workspacesRoot: path.join(caseDir, 'ws'), configFile },
  });
  stacks.push(stack);
  return `http://127.0.0.1:${stack.admin.port}/api/v1`;
}

async function call<T>(base: string, method: 'GET' | 'PUT', pathname: string, body?: unknown): Promise<{ status: number; data: T; msg?: string }> {
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = (await response.json()) as { data: T; msg?: string };
  return { status: response.status, data: json.data, ...(json.msg !== undefined ? { msg: json.msg } : {}) };
}

// 伪造凭据：VOICE_TOKEN 故意不像任何已知密钥形态——验证的是按键名脱敏；BRAIN_KEY 形似 sk- 密钥
const VOICE_TOKEN = 'o5-backend-pass-0123456789';
const BRAIN_KEY = 'sk-brain0123456789abcdefghij';

const endpointA: SavedVoiceEndpoint = {
  id: 've_a',
  label: '网关 A',
  backendWsUrl: 'wss://o5.example.com/ws',
  backendToken: VOICE_TOKEN,
  dialect: 'semantic-v3',
  checkpointProfileId: 'demo_checkpoint_v1',
  ttsPromptAudioPath: '/data/ref06.wav',
  note: '主力部署',
  createdAt: 1_760_000_000_000,
  updatedAt: 1_760_000_000_001,
};
const endpointB: SavedVoiceEndpoint = {
  id: 've_b',
  label: 'realtime 直连',
  backendWsUrl: 'ws://10.0.0.8:9000/ws',
  dialect: 'realtime-plain',
  createdAt: 1_760_000_000_002,
  updatedAt: 1_760_000_000_002,
};
const modelA: SavedBrainModel = {
  id: 'bm_a',
  label: 'DeepSeek V4',
  provider: 'deepseek',
  endpoint: 'https://api.deepseek.com/v1',
  model: 'deepseek-chat',
  apiKey: BRAIN_KEY,
  createdAt: 1_760_000_000_000,
  updatedAt: 1_760_000_000_000,
};
const modelB: SavedBrainModel = {
  id: 'bm_b',
  label: '本机 Ollama',
  provider: 'ollama',
  endpoint: 'http://localhost:11434/v1',
  model: 'qwen3:32b',
  note: '免 key',
  createdAt: 1_760_000_000_003,
  updatedAt: 1_760_000_000_003,
};

const STACK_TIMEOUT_MS = 60_000;

describe('GET /config/export × 已保存的模型 / 端点列表', () => {
  it(
    '写入合法数组 → 描述原样回明文 → 导出里每条 backendToken / apiKey 抹空、其它字段原样、$redacted 记位置',
    async () => {
      const base = await startStack();
      expect((await call(base, 'PUT', '/config/o5-adapter', { values: { savedEndpoints: [endpointA, endpointB] } })).status).toBe(200);
      expect((await call(base, 'PUT', '/config/brain', { values: { savedModels: [modelA, modelB] } })).status).toBe(200);

      const o5 = await call<ConfigNamespaceDescriptor>(base, 'GET', '/config/o5-adapter');
      const voice = o5.data.fields.find((field) => field.key === 'savedEndpoints');
      expect(voice).toMatchObject({ kind: 'json', source: 'db', value: [endpointA, endpointB] });
      expect(voice?.uiHint.secret).toBeUndefined();
      const registry = await call<ConfigNamespaceDescriptor[]>(base, 'GET', '/config/registry');
      const brainField = registry.data.find((item) => item.namespace === 'brain')?.fields.find((field) => field.key === 'savedModels');
      expect(brainField).toMatchObject({ kind: 'json', source: 'db', value: [modelA, modelB] });

      const response = await fetch(`${base}/config/export`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('application/json');
      expect(response.headers.get('content-disposition')).toContain(CONFIG_EXPORT_FILENAME);
      const text = await response.text();
      const document = JSON.parse(text) as Record<string, Record<string, unknown>> & { $redacted?: string[] };
      expect(document['o5-adapter']?.savedEndpoints).toEqual([{ ...endpointA, backendToken: '' }, endpointB]);
      expect(document.brain?.savedModels).toEqual([{ ...modelA, apiKey: '' }, modelB]);
      expect(document.$redacted).toEqual(expect.arrayContaining(['o5-adapter.savedEndpoints[0].backendToken', 'brain.savedModels[0].apiKey']));
      expect(text).not.toContain(VOICE_TOKEN);
      expect(text).not.toContain(BRAIN_KEY);
    },
    STACK_TIMEOUT_MS,
  );

  it(
    '条目缺 id / label、非数组 → 400 且 msg 带条目路径，原值不动；再写只含一条的数组 = 整体覆盖',
    async () => {
      const base = await startStack();
      expect((await call(base, 'PUT', '/config/o5-adapter', { values: { savedEndpoints: [endpointA] } })).status).toBe(200);
      expect((await call(base, 'PUT', '/config/brain', { values: { savedModels: [modelA] } })).status).toBe(200);

      const { id: _id, ...endpointWithoutId } = endpointB;
      void _id;
      const badVoice = await call(base, 'PUT', '/config/o5-adapter', { values: { savedEndpoints: [endpointA, endpointWithoutId] } });
      expect(badVoice.status).toBe(400);
      expect(badVoice.msg).toMatch(/savedEndpoints\.1\.id/);
      const { label: _label, ...modelWithoutLabel } = modelB;
      void _label;
      const badBrain = await call(base, 'PUT', '/config/brain', { values: { savedModels: [modelWithoutLabel] } });
      expect(badBrain.status).toBe(400);
      expect(badBrain.msg).toMatch(/savedModels\.0\.label/);
      expect((await call(base, 'PUT', '/config/brain', { values: { savedModels: 'deepseek' } })).status).toBe(400);

      const o5 = await call<ConfigNamespaceDescriptor>(base, 'GET', '/config/o5-adapter');
      expect(o5.data.fields.find((field) => field.key === 'savedEndpoints')?.value).toEqual([endpointA]);
      const brain = await call<ConfigNamespaceDescriptor>(base, 'GET', '/config/brain');
      expect(brain.data.fields.find((field) => field.key === 'savedModels')?.value).toEqual([modelA]);

      expect((await call(base, 'PUT', '/config/o5-adapter', { values: { savedEndpoints: [endpointB] } })).status).toBe(200);
      const after = await call<ConfigNamespaceDescriptor>(base, 'GET', '/config/o5-adapter');
      expect(after.data.fields.find((field) => field.key === 'savedEndpoints')?.value).toEqual([endpointB]);
    },
    STACK_TIMEOUT_MS,
  );
});
