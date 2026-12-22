/**
 * 前台工具与提示词配置 API：真实目录/预览透传，工具 description 可读写且错误语义稳定。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import {
  AdminValidationError,
  type ForegroundPromptPreview,
  type ForegroundPromptPreviewInput,
  type ForegroundToolInfo,
  type InteractionBridgeGateway,
  type ToolAdminGateway,
  BUILTIN_PROMPT_LANGUAGES,
  resolvePromptLanguage,
} from '@cpmo/protocol';
import { createApiRouter } from '../src/routes';

const servers: http.Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function listen(options: Parameters<typeof createApiRouter>[0]): Promise<string> {
  const app = express();
  app.use(express.json());
  app.use('/api/v1', createApiRouter(options));
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
}

const foregroundTools: ForegroundToolInfo[] = [
  {
    name: 'web_search',
    description: '搜索公开网页',
    source: 'builtin',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    enabled: true,
    configuredEnabled: true,
    configKey: 'searchEnabled',
  },
];

function preview(input: ForegroundPromptPreviewInput): ForegroundPromptPreview {
  const timezone = input.timezone ?? 'UTC';
  const locale = input.locale ?? 'zh-CN';
  const utcOffsetMinutes = input.utcOffsetMinutes ?? 0;
  return {
    promptLanguage: resolvePromptLanguage(input.locale),
    systemSegments: ['system'],
    taskPromptTemplate: 'timezone={{timezone}}',
    renderedTaskPrompt: `timezone=${timezone}`,
    runtimeContext: `[会话运行时上下文]\ntimezone=${timezone}`,
    generatedToolHints: '需要联网时调用 web_search。',
    policySegments: [],
    finalTaskPrompt: `timezone=${timezone}`,
    enabledTools: ['web_search'],
    toolDescriptions: [{ name: 'web_search', description: '搜索公开网页' }],
    runtime: {
      sessionId: 'preview',
      timezone,
      locale,
      utcOffsetMinutes,
      sessionStartedAt: '2026-09-12T00:00:00.000Z',
      currentTimeIso: '2026-09-12T00:00:00.000Z',
      enabledTools: ['web_search'],
    },
    variables: [
      { name: 'timezone', description: '浏览器 IANA 时区', placeholder: '{{timezone}}', value: timezone },
    ],
  };
}

function fakeInteraction(): InteractionBridgeGateway {
  return {
    mode: () => 'core',
    createDuplex: () => {
      throw new Error('not under test');
    },
    listSessions: () => [],
    sessionDetail: () => undefined,
    setPinned: () => false,
    setTitle: () => false,
    setArchived: () => 'not_found',
    setSessionGroup: () => 'not_found',
    deleteSession: () => 'not_found',
    listSessionGroups: () => [],
    createSessionGroup: () => ({ ok: false, reason: 'duplicate' }),
    renameSessionGroup: () => ({ ok: false, reason: 'not_found' }),
    deleteSessionGroup: () => undefined,
    listForegroundTools: () => foregroundTools,
    previewForegroundPrompt: vi.fn(preview),
    listPromptLanguages: () => [...BUILTIN_PROMPT_LANGUAGES, { locale: 'ja-JP', label: '日本語', builtin: false, base: 'en' }],
  };
}

function fakeToolAdmin(): ToolAdminGateway {
  let descriptionOverride = '';
  return {
    getSwitches: (name) => ({ name, frontend: true, background: true, skill: true }),
    setSwitches: (name, input) => ({ name, ...(input as { frontend: boolean; background: boolean; skill: boolean }) }),
    getDescription: (name) => ({ name, descriptionOverride }),
    setDescription: (name, input) => {
      const description = (input as { description?: unknown }).description;
      if (typeof description !== 'string') throw new AdminValidationError('工具提示词校验失败');
      descriptionOverride = description.trim();
      return { name, descriptionOverride };
    },
    listDynamic: () => [],
    approveDynamic: () => 'not_found',
    rejectDynamic: () => 'not_found',
  };
}

describe('GET /tools/foreground 与 /interaction/prompt-preview', () => {
  it('返回真实目录，并把浏览器时区参数透传给提示词预览网关', async () => {
    const interaction = fakeInteraction();
    const base = await listen({ interaction });

    const toolsResponse = await fetch(`${base}/tools/foreground`);
    expect(toolsResponse.status).toBe(200);
    expect((await toolsResponse.json()) as { data: ForegroundToolInfo[] }).toMatchObject({ data: foregroundTools });

    const previewResponse = await fetch(
      `${base}/interaction/prompt-preview?timezone=Asia%2FShanghai&locale=zh-CN&utcOffsetMinutes=480`,
    );
    expect(previewResponse.status).toBe(200);
    const body = (await previewResponse.json()) as { data: ForegroundPromptPreview };
    expect(body.data.runtime).toMatchObject({ timezone: 'Asia/Shanghai', locale: 'zh-CN', utcOffsetMinutes: 480 });
    expect(interaction.previewForegroundPrompt).toHaveBeenCalledWith({
      timezone: 'Asia/Shanghai',
      locale: 'zh-CN',
      utcOffsetMinutes: 480,
    });
  });

  it('interaction 网关缺席时三个接口都返回 503', async () => {
    const base = await listen({});
    expect((await fetch(`${base}/tools/foreground`)).status).toBe(503);
    expect((await fetch(`${base}/interaction/prompt-preview`)).status).toBe(503);
    expect((await fetch(`${base}/interaction/prompt-languages`)).status).toBe(503);
  });

  it('预览按 locale 带回提示词语种；GET /interaction/prompt-languages 返回网关给的语种列表', async () => {
    const base = await listen({ interaction: fakeInteraction() });
    const previewBody = (await (await fetch(`${base}/interaction/prompt-preview?locale=en-GB`)).json()) as { data: ForegroundPromptPreview };
    expect(previewBody.data.promptLanguage).toMatchObject({ locale: 'en-US', base: 'en', builtin: true });
    const response = await fetch(`${base}/interaction/prompt-languages`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: Array<{ locale: string; builtin: boolean }> };
    expect(body.data.map((item) => item.locale)).toEqual(['zh-CN', 'en-US', 'ja-JP']);
    expect(body.data.map((item) => item.builtin)).toEqual([true, true, false]);
  });
});

describe('GET/PUT /tools/:name/description', () => {
  it('支持读取、写入和空字符串恢复默认提示词', async () => {
    const base = await listen({ toolAdmin: fakeToolAdmin() });
    const get = () => fetch(`${base}/tools/web_search/description`);
    const put = (description: unknown) =>
      fetch(`${base}/tools/web_search/description`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ description }),
      });

    expect(await (await get()).json()).toMatchObject({ data: { name: 'web_search', descriptionOverride: '' } });
    expect(await (await put('仅搜索可核验的公开网页。')).json()).toMatchObject({
      data: { name: 'web_search', descriptionOverride: '仅搜索可核验的公开网页。' },
    });
    expect(await (await put('')).json()).toMatchObject({
      data: { name: 'web_search', descriptionOverride: '' },
    });
  });

  it('非法请求折叠为 400，网关缺席返回 503', async () => {
    const base = await listen({ toolAdmin: fakeToolAdmin() });
    const bad = await fetch(`${base}/tools/web_search/description`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description: 42 }),
    });
    expect(bad.status).toBe(400);

    const withoutGateway = await listen({});
    expect((await fetch(`${withoutGateway}/tools/web_search/description`)).status).toBe(503);
  });
});
