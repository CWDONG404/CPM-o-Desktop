/**
 * 桩 LLM 服务器（e2e 夹具）：OpenAI 兼容的 HTTP 端点，让产品里真实的 brain OpenAI 客户端
 * （packages/core/src/plugins/brain/index.ts OpenAiLlmClient：POST `${endpoint}/chat/completions`，
 * 不带 stream，读 choices[0].message.content / tool_calls）连上来。
 *
 * - POST /v1/chat/completions → 回 OpenAI 形状 {choices:[{message:{role:'assistant', content}}]}，
 *   content 由 reply 回调决定（缺省恒回同一句确定性结论）；
 * - GET /v1/models → 回一个模型列表（连通检测类请求不至于 404）；
 * - 每个请求的 method/url/headers/body 逐条留痕（requests），供断言鉴权头、model、messages；
 *   配合 delayMs 还记下回复是否写出（answered）/ 写出前客户端是否已断开（aborted = 产品中断了 in-flight 请求）。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

/** OpenAI chat 消息（宽松：content 可能是字符串或多段数组）。 */
export interface StubChatMessage {
  role?: string;
  content?: unknown;
  [key: string]: unknown;
}

/** 一次 chat/completions 请求体（宽松）。 */
export interface StubChatRequestBody {
  model?: string;
  messages?: StubChatMessage[];
  tools?: unknown[];
  [key: string]: unknown;
}

/** 一条请求留痕。 */
export interface StubLlmRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  /** JSON 解析后的请求体（非 JSON 时为 undefined）。 */
  body: StubChatRequestBody | undefined;
  rawBody: string;
  at: number;
  /** 回复已完整写出（delayMs 到点、res finish）。 */
  answered: boolean;
  /** 回复写出前客户端先断开（产品取消任务、中断了 in-flight 请求）。 */
  aborted: boolean;
}

export interface LlmStubOptions {
  /** 按请求体决定回复文本（缺省恒回 DEFAULT_STUB_LLM_REPLY）。 */
  reply?: (body: StubChatRequestBody) => string;
  /** 人为延迟（毫秒，模拟模型推理耗时；缺省 0）；给函数则按请求体决定（如只让任务请求慢、路由判定快）。 */
  delayMs?: number | ((body: StubChatRequestBody) => number);
}

export interface LlmStubServer {
  /** 给产品配置的 brain.endpoint（带 /v1 基地址）。 */
  readonly endpoint: string;
  readonly port: number;
  readonly requests: StubLlmRequest[];
  /** 只取 chat/completions 请求。 */
  chatRequests(): StubLlmRequest[];
  close(): Promise<void>;
}

export const DEFAULT_STUB_LLM_REPLY = '明天北京晴，最高 26 度。';

/** 把一条消息的 content 摊平成文本（多段数组取 text 项）。 */
export function messageText(message: StubChatMessage): string {
  const content = message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : String((part as { text?: unknown }).text ?? '')))
      .join('');
  }
  return '';
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

export async function startLlmStub(options: LlmStubOptions = {}): Promise<LlmStubServer> {
  const requests: StubLlmRequest[] = [];
  let seq = 0;

  const server = http.createServer((req, res) => {
    void (async () => {
      const rawBody = await readBody(req);
      let body: StubChatRequestBody | undefined;
      try {
        body = rawBody === '' ? undefined : (JSON.parse(rawBody) as StubChatRequestBody);
      } catch {
        body = undefined;
      }
      const url = req.url ?? '/';
      const record: StubLlmRequest = {
        method: req.method ?? 'GET',
        url,
        headers: req.headers,
        body,
        rawBody,
        at: Date.now(),
        answered: false,
        aborted: false,
      };
      requests.push(record);
      res.once('finish', () => {
        record.answered = true;
      });
      res.once('close', () => {
        if (!res.writableFinished) record.aborted = true;
      });
      const pathname = new URL(url, 'http://127.0.0.1').pathname;

      if (req.method === 'GET' && pathname === '/v1/models') {
        sendJson(res, 200, { object: 'list', data: [{ id: 'stub-model', object: 'model', owned_by: 'e2e-stub' }] });
        return;
      }
      if (req.method !== 'POST' || pathname !== '/v1/chat/completions') {
        sendJson(res, 404, { error: { message: `桩 LLM 不支持 ${req.method} ${pathname}` } });
        return;
      }
      if (body === undefined) {
        sendJson(res, 400, { error: { message: '请求体不是 JSON' } });
        return;
      }
      const delayMs = typeof options.delayMs === 'function' ? options.delayMs(body) : options.delayMs;
      if (delayMs !== undefined && delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      const content = options.reply ? options.reply(body) : DEFAULT_STUB_LLM_REPLY;
      seq += 1;
      sendJson(res, 200, {
        id: `chatcmpl-e2e-${seq}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: body.model ?? 'stub-model',
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    })().catch((error: unknown) => {
      if (!res.headersSent) sendJson(res, 500, { error: { message: String(error) } });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;

  return {
    endpoint: `http://127.0.0.1:${port}/v1`,
    port,
    requests,
    chatRequests: () => requests.filter((request) => request.url.includes('/chat/completions')),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
