/**
 * Brain-as-a-Service —— 后台模型（大脑）对外接口。
 *
 * 场景：只想要"多步推理 + 全量工具（web_search/shell/记忆/…）的后台委派能力"，
 * 不接前台 O5 双工链路的调用方（其他服务/脚本/AI agent）。
 *
 * 路由（挂在 /api/v1/brain 下）：
 * - GET  /brain/docs | /brain/docs.md | /brain/llms.txt   接入文档（免鉴权，给人和 AI）
 * - POST /brain/warmup                                    手动预热（等预热完成后返回结果）
 * - POST /brain/tasks                                     提交任务（异步，立即返回 taskId）
 * - GET  /brain/tasks/:id                                 查询任务（含结果全文）
 * - GET  /brain/tasks/:id/wait?timeoutMs=                 长轮询等终态
 * - POST /brain/v1/chat/completions                       OpenAI 兼容同步入口（内部 = 提交+等待）
 * - POST /brain/sessions                                  建会话（会话版：多轮委派共享上下文）
 * - GET  /brain/sessions | /sessions/:id | /sessions/:id/messages?after=
 * - POST /brain/sessions/:id/messages                     会话内提交一轮（可选 waitMs 同步等）
 * - DELETE /brain/sessions/:id                            删会话
 *
 * 鉴权：Bearer key（配置中心 brain.apiAuthKey / 环境变量 BRAIN_API_AUTH_KEY）；
 * 两处都空 = 对外 API 关闭（403 指路），文档路由永远开放。
 */
import { Router, type Request, type Response } from 'express';
import { API_CODE, fail, ok, type BrainGateway, type BrainTaskResult } from '@cpmo/protocol';
import {
  HTTP_BAD_REQUEST,
  HTTP_FORBIDDEN,
  HTTP_NOT_FOUND,
  HTTP_SERVICE_UNAVAILABLE,
  HTTP_UNAUTHORIZED,
  MSG_BRAIN_NOT_WIRED,
} from './constants';

/** 单请求 request 文本上限（防误传超大 payload 拖垮 ReAct 上下文）。 */
const REQUEST_MAX_CHARS = 16_000;
/** wait 长轮询超时上下界与默认值。 */
const WAIT_TIMEOUT_DEFAULT_MS = 30_000;
const WAIT_TIMEOUT_MAX_MS = 120_000;
/** OpenAI 兼容入口的同步等待上限（brain 任务 P50 ~15s，给足余量）。 */
const CHAT_SYNC_TIMEOUT_MS = 120_000;

// ─────────────────────────────────────────────────────────────
// 鉴权
// ─────────────────────────────────────────────────────────────

function authenticate(req: Request, res: Response, gateway: BrainGateway): boolean {
  const expected = gateway.apiAuthKey();
  if (expected === undefined) {
    res
      .status(HTTP_FORBIDDEN)
      .json(
        fail(
          '后台模型对外 API 未开启：在管理界面「设置 › 模型与端点 › 任务模型」的「高级设置」里填「对外 API 鉴权 Key」（或设环境变量 BRAIN_API_AUTH_KEY）后即开启',
          API_CODE.ERROR,
        ),
      );
    return false;
  }
  const raw = req.headers.authorization ?? '';
  const token = raw.startsWith('Bearer ') ? raw.slice('Bearer '.length).trim() : '';
  if (token === '' || token !== expected) {
    res
      .status(HTTP_UNAUTHORIZED)
      .json(fail('missing or invalid API key（Authorization: Bearer <key>；接入文档见 /api/v1/brain/docs）', API_CODE.ERROR));
    return false;
  }
  return true;
}

/** memoryNamespace 非法标记（parseMemoryNamespace 已写响应，调用方直接 return）。 */
const INVALID_NS = Symbol('invalid-namespace');

/**
 * 请求级记忆命名空间解析：缺省 undefined（走 memory.namespace 配置域=共同记忆）；
 * 显式给时限长度与字符集（防路径/注入类花活）。非法时写 400 并返回 INVALID_NS。
 */
function parseMemoryNamespace(raw: unknown, res: Response): string | undefined | typeof INVALID_NS {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || raw.trim() === '' || raw.length > 64 || !/^[\w.-]+$/.test(raw.trim())) {
    res
      .status(HTTP_BAD_REQUEST)
      .json(fail('memoryNamespace 非法：限字母/数字/下划线/点/连字符，≤64 字符', API_CODE.BAD_REQUEST));
    return INVALID_NS;
  }
  return raw.trim();
}

// ─────────────────────────────────────────────────────────────
// 路由
// ─────────────────────────────────────────────────────────────

export function registerBrainApiRoutes(router: Router, gateway?: BrainGateway): void {
  const requireGateway = (res: Response): BrainGateway | undefined => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_BRAIN_NOT_WIRED, API_CODE.INTERNAL));
      return undefined;
    }
    return gateway;
  };

  // ── 文档（免鉴权）──
  router.get('/brain/docs', (_req, res) => {
    res.type('html').send(renderDocsHtml());
  });
  const markdown = (_req: Request, res: Response): void => {
    res.type('text/markdown; charset=utf-8').send(DOCS_MARKDOWN);
  };
  router.get('/brain/docs.md', markdown);
  router.get('/brain/llms.txt', markdown);

  // ── 手动预热 ──
  router.post('/brain/warmup', (req, res) => {
    const brain = requireGateway(res);
    if (!brain || !authenticate(req, res, brain)) return;
    brain
      .warmup()
      .then((result) => res.json(ok(result)))
      .catch((error) => res.status(500).json(fail(String(error), API_CODE.INTERNAL)));
  });

  // ── 会话版：多轮委派共享上下文 ──
  router.post('/brain/sessions', (req, res) => {
    const brain = requireGateway(res);
    if (!brain || !authenticate(req, res, brain)) return;
    const body = req.body as { title?: unknown; memoryNamespace?: unknown } | undefined;
    const title = typeof body?.title === 'string' ? body.title.slice(0, 200) : undefined;
    const memoryNamespace = parseMemoryNamespace(body?.memoryNamespace, res);
    if (memoryNamespace === INVALID_NS) return;
    res.status(201).json(ok(brain.createSession(title, memoryNamespace)));
  });

  router.get('/brain/sessions', (req, res) => {
    const brain = requireGateway(res);
    if (!brain || !authenticate(req, res, brain)) return;
    res.json(ok(brain.listSessions()));
  });

  router.get('/brain/sessions/:id', (req, res) => {
    const brain = requireGateway(res);
    if (!brain || !authenticate(req, res, brain)) return;
    const session = brain.getSession(req.params.id);
    if (!session) {
      res.status(HTTP_NOT_FOUND).json(fail(`session not found: ${req.params.id}（不存在或已过保留期）`, API_CODE.NOT_FOUND));
      return;
    }
    res.json(ok(session));
  });

  router.get('/brain/sessions/:id/messages', (req, res) => {
    const brain = requireGateway(res);
    if (!brain || !authenticate(req, res, brain)) return;
    const after = Number(req.query.after) || 0;
    const messages = brain.sessionMessages(req.params.id, after);
    if (messages === undefined) {
      res.status(HTTP_NOT_FOUND).json(fail(`session not found: ${req.params.id}`, API_CODE.NOT_FOUND));
      return;
    }
    res.json(ok(messages));
  });

  router.post('/brain/sessions/:id/messages', (req, res) => {
    const brain = requireGateway(res);
    if (!brain || !authenticate(req, res, brain)) return;
    const body = req.body as { request?: unknown; waitMs?: unknown } | undefined;
    const request = typeof body?.request === 'string' ? body.request.trim() : '';
    if (request === '') {
      res.status(HTTP_BAD_REQUEST).json(fail('body.request 必填（本轮要委派的任务描述）', API_CODE.BAD_REQUEST));
      return;
    }
    if (request.length > REQUEST_MAX_CHARS) {
      res.status(HTTP_BAD_REQUEST).json(fail(`body.request 超长（上限 ${REQUEST_MAX_CHARS} 字符）`, API_CODE.BAD_REQUEST));
      return;
    }
    const outcome = brain.postSessionMessage(req.params.id, request);
    if (!outcome.accepted || !outcome.task) {
      const status = outcome.code === 'not_found' ? HTTP_NOT_FOUND : 409;
      res.status(status).json(fail(outcome.reason ?? '提交被拒', API_CODE.ERROR));
      return;
    }
    // waitMs>0：同步等本轮终态（结论也会写回会话）；0/缺省立即返回 taskId
    const waitMs = Math.min(Math.max(Number(body?.waitMs) || 0, 0), WAIT_TIMEOUT_MAX_MS);
    if (waitMs === 0) {
      res.status(201).json(ok(outcome.task));
      return;
    }
    brain
      .wait(outcome.task.id, waitMs)
      .then((task) => res.status(201).json(ok(task ?? outcome.task)))
      .catch((error) => res.status(500).json(fail(String(error), API_CODE.INTERNAL)));
  });

  router.delete('/brain/sessions/:id', (req, res) => {
    const brain = requireGateway(res);
    if (!brain || !authenticate(req, res, brain)) return;
    if (!brain.deleteSession(req.params.id)) {
      res.status(HTTP_NOT_FOUND).json(fail(`session not found: ${req.params.id}`, API_CODE.NOT_FOUND));
      return;
    }
    res.json(ok({ deleted: true }));
  });

  // ── 提交任务（异步）──
  router.post('/brain/tasks', (req, res) => {
    const brain = requireGateway(res);
    if (!brain || !authenticate(req, res, brain)) return;
    const body = req.body as { request?: unknown; mode?: unknown; memoryNamespace?: unknown } | undefined;
    const request = typeof body?.request === 'string' ? body.request.trim() : '';
    if (request === '') {
      res.status(HTTP_BAD_REQUEST).json(fail('body.request 必填（要委派给后台模型的任务描述）', API_CODE.BAD_REQUEST));
      return;
    }
    if (request.length > REQUEST_MAX_CHARS) {
      res.status(HTTP_BAD_REQUEST).json(fail(`body.request 超长（上限 ${REQUEST_MAX_CHARS} 字符）`, API_CODE.BAD_REQUEST));
      return;
    }
    const mode = typeof body?.mode === 'string' && body.mode !== '' ? body.mode : undefined;
    const memoryNamespace = parseMemoryNamespace(body?.memoryNamespace, res);
    if (memoryNamespace === INVALID_NS) return;
    res.status(201).json(ok(brain.delegate(request, mode, memoryNamespace)));
  });

  // ── 查询 ──
  router.get('/brain/tasks/:id', (req, res) => {
    const brain = requireGateway(res);
    if (!brain || !authenticate(req, res, brain)) return;
    const task = brain.observe(req.params.id);
    if (!task) {
      // 内存台账之外（已淘汰 / 重启回灌之外）的任务由网关回落库，这里 404 = 库里也没有这个任务
      res.status(HTTP_NOT_FOUND).json(fail(`task not found: ${req.params.id}`, API_CODE.NOT_FOUND));
      return;
    }
    res.json(ok(task));
  });

  // ── 任务中间消息（进度心跳/工具轮前导；长任务"在干什么"外部可见）──
  router.get('/brain/tasks/:id/messages', (req, res) => {
    const brain = requireGateway(res);
    if (!brain || !authenticate(req, res, brain)) return;
    const after = Number(req.query.after) || 0;
    const messages = brain.messages(req.params.id, after);
    if (messages === undefined) {
      res.status(HTTP_NOT_FOUND).json(fail(`task not found: ${req.params.id}`, API_CODE.NOT_FOUND));
      return;
    }
    res.json(ok(messages));
  });

  // ── 长轮询等终态 ──
  router.get('/brain/tasks/:id/wait', (req, res) => {
    const brain = requireGateway(res);
    if (!brain || !authenticate(req, res, brain)) return;
    const timeoutMs = Math.min(
      Math.max(Number(req.query.timeoutMs) || WAIT_TIMEOUT_DEFAULT_MS, 0),
      WAIT_TIMEOUT_MAX_MS,
    );
    brain
      .wait(req.params.id, timeoutMs)
      .then((task) => {
        if (!task) {
          res.status(HTTP_NOT_FOUND).json(fail(`task not found: ${req.params.id}`, API_CODE.NOT_FOUND));
          return;
        }
        res.json(ok(task));
      })
      .catch((error) => res.status(500).json(fail(String(error), API_CODE.INTERNAL)));
  });

  // ── OpenAI 兼容同步入口（提交 + 等待包装）──
  router.post('/brain/v1/chat/completions', (req, res) => {
    const brain = requireGateway(res);
    if (!brain || !authenticate(req, res, brain)) return;
    const body = req.body as { messages?: Array<{ role?: string; content?: unknown }>; stream?: unknown } | undefined;
    if (body?.stream === true) {
      res.status(HTTP_BAD_REQUEST).json(fail('stream 暂不支持：委派任务为整段结论回传，请去掉 stream 或用 /brain/tasks 异步接口', API_CODE.BAD_REQUEST));
      return;
    }
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    // 取最后一条 user 消息作为委派任务（system 由 brain 配置面统一管理，忽略传入 system）
    const lastUser = [...messages].reverse().find((message) => message.role === 'user');
    const request = typeof lastUser?.content === 'string' ? lastUser.content.trim() : '';
    if (request === '') {
      res.status(HTTP_BAD_REQUEST).json(fail('messages 中缺少 user 消息（content 须为字符串）', API_CODE.BAD_REQUEST));
      return;
    }
    if (request.length > REQUEST_MAX_CHARS) {
      res.status(HTTP_BAD_REQUEST).json(fail(`user 消息超长（上限 ${REQUEST_MAX_CHARS} 字符）`, API_CODE.BAD_REQUEST));
      return;
    }
    const submitted = brain.delegate(request);
    brain
      .wait(submitted.id, CHAT_SYNC_TIMEOUT_MS)
      .then((task) => {
        res.json(toChatCompletion(task ?? submitted));
      })
      .catch((error) => res.status(500).json(fail(String(error), API_CODE.INTERNAL)));
  });
}

/** 委派任务 → OpenAI chat completion 响应形状（非终态视为超时错误）。 */
function toChatCompletion(task: BrainTaskResult): Record<string, unknown> {
  const terminal = task.status === 'done' || task.status === 'failed' || task.status === 'cancelled' || task.status === 'destroyed';
  const content =
    task.status === 'done'
      ? task.result ?? ''
      : terminal
        ? `任务${task.status === 'cancelled' ? '已取消' : '失败'}：${task.error ?? '未知原因'}`
        : `任务仍在执行（${task.status}，第 ${task.rounds} 轮）：请用 GET /api/v1/brain/tasks/${task.id}/wait 继续等待`;
  return {
    id: `chatcmpl-${task.id}`,
    object: 'chat.completion',
    created: Math.floor(task.createdAt / 1000),
    // 对外 API 契约值（OpenAI 兼容入口的 model 字段），不随产品更名
    model: 'cpm-harness-brain',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content },
        finish_reason: task.status === 'done' ? 'stop' : terminal ? 'error' : 'length',
      },
    ],
    // 扩展字段：委派任务原始信息（OpenAI 客户端会忽略未知字段）
    cpm_task: { id: task.id, status: task.status, rounds: task.rounds },
  };
}

// ─────────────────────────────────────────────────────────────
// 接入文档（免鉴权；/brain/docs HTML 与 /brain/docs.md /brain/llms.txt 同源）
// ─────────────────────────────────────────────────────────────

const DOCS_MARKDOWN = `# CPM-o Desktop 后台模型（Brain）对外接口

> 本页免鉴权，供人和 AI（agent/LLM）阅读。HTML 版：\`/api/v1/brain/docs\`；本文即 \`/docs.md\` 与 \`/llms.txt\`。

## 一句话

把 CPM-o Desktop 的**后台委派能力**（Qwen/GLM 级文本模型 + ReAct 多步推理 + 全量工具：联网搜索 web_search、shell 执行、记忆检索/写入、子 Agent 等）以 HTTP API 单独提供——你不需要接前台 MiniCPM-o 5.5 双工链路，也能用"提交一句话任务 → 拿到一句可直接使用的结论"。

## 鉴权

所有任务接口需要 \`Authorization: Bearer <key>\`。key 由 CPM-o Desktop 管理员在管理界面「设置 › 模型与端点 › 任务模型」的「高级设置」里填「对外 API 鉴权 Key」（或环境变量 \`BRAIN_API_AUTH_KEY\`）；未设置时对外 API 整体关闭（403）。

## 两种用法

### A. 异步任务（推荐：委派任务通常 10~60 秒）

\`\`\`sh
# 1) 提交（立即返回 taskId）
curl -s -X POST $BASE/api/v1/brain/tasks \\
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \\
  -d '{"request":"查一下明天北京的天气，给一句话结论"}'
# → {"code":0,"data":{"id":"task_xxxx","status":"pending",...}}

# 2) 长轮询等终态（timeoutMs ≤120000；超时返回当前快照，继续调即可）
curl -s "$BASE/api/v1/brain/tasks/task_xxxx/wait?timeoutMs=60000" \\
  -H "Authorization: Bearer $KEY"
# → data.status: done | failed | cancelled；done 时 data.result 为最终结论

# 也可随时查快照（不等待）：GET /api/v1/brain/tasks/task_xxxx
\`\`\`

### B. OpenAI 兼容同步入口（改个 base_url 就能接）

\`\`\`python
from openai import OpenAI

client = OpenAI(base_url="$BASE/api/v1/brain/v1", api_key="<key>")
resp = client.chat.completions.create(
    model="cpm-harness-brain",  # 对外 API 契约值，不随产品更名；model 字段仅占位，实际模型由 CPM-o Desktop 配置面决定
    messages=[{"role": "user", "content": "搜索 sqlite-vec 的最新版本号并给一句话结论"}],
)
print(resp.choices[0].message.content)
\`\`\`

约束：不支持 \`stream\`（委派结论整段回传）；\`system\` 消息被忽略（系统提示词由 CPM-o Desktop 配置面统一管理）；同步等待上限 120s，超时会返回"仍在执行"的说明与 taskId（转异步接口继续等）。**该入口只取最后一条 user 消息、不维护上下文**——多轮对话请用下面的会话接口。

### C. 会话（多轮委派共享上下文）

一个会话 = 多轮委派共享上下文：每轮的请求与最终结论会作为下一轮的背景注入（ReAct 内部的工具调用过程不进上下文）。上下文落库，CPM-o Desktop 重启后可继续。

\`\`\`sh
# 1) 建会话
curl -s -X POST $BASE/api/v1/brain/sessions \\
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{"title":"行程规划"}'
# → {"data":{"id":"bsess_xxxx",...}}

# 2) 会话内提交一轮（waitMs>0 同步等结论，≤120000；缺省异步返回 taskId）
curl -s -X POST $BASE/api/v1/brain/sessions/bsess_xxxx/messages \\
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \\
  -d '{"request":"查一下明天北京的天气","waitMs":60000}'

# 3) 追问（自动带上一轮上下文："那后天呢" 能被正确理解）
curl -s -X POST $BASE/api/v1/brain/sessions/bsess_xxxx/messages \\
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \\
  -d '{"request":"那后天呢？","waitMs":60000}'

# 查看上下文 / 删会话
curl -s "$BASE/api/v1/brain/sessions/bsess_xxxx/messages" -H "Authorization: Bearer $KEY"
curl -s -X DELETE "$BASE/api/v1/brain/sessions/bsess_xxxx" -H "Authorization: Bearer $KEY"
\`\`\`

会话语义：单会话同时只允许一轮进行中（并发提交回 409 busy）；轮数上限与上下文预算在管理界面「设置 › 模型与端点 › 任务模型」配置（超预算时最旧轮先淘汰）；距最近活动超过保留天数（默认 7 天）的会话连同上下文自动清理。

### 记忆命名空间（调用项目自主决定共享/独立记忆）

CPM-o Desktop 有跨任务长期记忆（任务提炼、笔记、用户画像），按**命名空间**隔离。调用方按需选择：

- **共同记忆（缺省）**：不传 \`memoryNamespace\` → 走 CPM-o Desktop 管理面「记忆」页 › 设置 › 记忆中心里「记忆命名空间」的当前域（默认 default）。你的任务能检索到全局沉淀，收尾提炼也回馈到共同记忆。
- **独立记忆**：\`POST /brain/tasks\` 或 \`POST /brain/sessions\` 传 \`"memoryNamespace": "my-project"\`（字母/数字/._-，≤64 字符）→ 该任务/会话内的记忆检索（search_memory）、笔记（note_save）、画像写入与收尾提炼**全部只在该域**——不读也不写共同记忆。适合：多项目共用一台 CPM-o Desktop、测试联调、租户隔离。
- 会话级传一次即可，各轮任务自动继承（会话对象的 \`memoryNamespace\` 字段可查）。

\`\`\`sh
# 独立记忆域的任务：检索/提炼都只在 proj-alpha 域
curl -s -X POST $BASE/api/v1/brain/tasks \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"request":"总结这周的实验结论","memoryNamespace":"proj-alpha"}'
\`\`\`

### D. 预热

任务模型服务端可能有冷启动（首次调用偏慢）。在提交任务前可先打一发预热：

\`\`\`sh
curl -s -X POST $BASE/api/v1/brain/warmup -H "Authorization: Bearer $KEY"
# → {"data":{"warmed":true,"ok":true,"elapsedMs":2970}}
# skipped: disabled=管理面「会话预热」开关未开 / unconfigured=未配模型 key / fresh=5 分钟内已热过
\`\`\`

注意：预热受管理面「设置 › 模型与端点 › 任务模型」里的「会话预热」开关控制（关闭时返回 skipped=disabled）；等预热完成才返回，最长约 30s。

## 任务里可用的能力增补（request 里自然语言直接说即可）

- **画布展示**：「用画布展示各月销量柱状图」→ 后台 \`show_canvas\` 产出交互画布（柱/饼/折线/选择/自定义沙盒页），展示在 CPM-o Desktop 界面对话右栏画布区并落历史台账；收藏过的模板可说「用 xx 模板填这批数据」复现同款。
- **网页直读**：「读一下 https://… 给要点」→ \`read_web\` 正文提取（超长自动落记忆工件）。
- **写文件并打开**：「写个 report.html 然后打开给我看」→ \`file_write\` + \`open_path\`（在 CPM-o Desktop 所在电脑的默认应用打开；无头/沙盒部署该工具自动不可用）。
- **浏览器操作**：CPM-o Desktop 设置页启用 Playwright MCP（browser server）后可说「打开 xx 网站点一下…」（\`mcp_browser_*\` 导航/点击/截图，高风险走授权门）。

注意：API 调用方拿到的产出仍是**文本结论**；画布 / 桌面打开 / 浏览器这些"界面与桌面副作用"发生在 CPM-o Desktop 侧（其界面与所在机器）。管理面接口（画布读取等）见 \`/api/v1/docs\`。

## 任务对象字段

| 字段 | 说明 |
|---|---|
| \`id\` | 任务号（\`task_\` 前缀） |
| \`status\` | \`pending → running → done / failed / cancelled / destroyed\` |
| \`rounds\` | 已执行的 ReAct 轮数 |
| \`result\` | done 时的最终结论（一句话，可直接口播/展示） |
| \`error\` | failed/cancelled 时的原因 |

## 端点一览

| 方法与路径 | 说明 | 鉴权 |
|---|---|---|
| \`POST /api/v1/brain/tasks\` | 提交任务，body \`{"request": "...", "mode"?, "memoryNamespace"?}\`，201 返回任务对象 | Bearer |
| \`GET /api/v1/brain/tasks/:id\` | 查询任务快照 | Bearer |
| \`GET /api/v1/brain/tasks/:id/wait?timeoutMs=30000\` | 长轮询等终态（上限 120000） | Bearer |
| \`GET /api/v1/brain/tasks/:id/messages?after=0\` | 任务中间消息增量拉取（结构化进度快照/工具结果/追加指令）；\`kind=progress\` 的行带 \`progress\` 体（round/maxRounds/phase/tool/elapsedMs），任务快照的 \`lastMessage\`/\`lastProgress\` 是其中最新一条 | Bearer |
| \`POST /api/v1/brain/v1/chat/completions\` | OpenAI 兼容同步入口（无上下文） | Bearer |
| \`POST /api/v1/brain/sessions\` | 建会话，body \`{"title"?, "memoryNamespace"?}\`（记忆域各轮继承） | Bearer |
| \`GET /api/v1/brain/sessions\` / \`/sessions/:id\` | 会话列表 / 快照（turns、activeTaskId） | Bearer |
| \`GET /api/v1/brain/sessions/:id/messages?after=0\` | 会话上下文增量拉取 | Bearer |
| \`POST /api/v1/brain/sessions/:id/messages\` | 会话内提交一轮，body \`{"request":"...","waitMs"?:60000}\`；409=busy/轮数用尽 | Bearer |
| \`DELETE /api/v1/brain/sessions/:id\` | 删会话（含上下文） | Bearer |
| \`POST /api/v1/brain/warmup\` | 手动预热（返回 warmed/skipped/elapsedMs） | Bearer |
| \`GET /api/v1/brain/docs\` \`/docs.md\` \`/llms.txt\` | 本文档 | 免鉴权 |

## 限制与语义（给 AI/Agent 的关键约定）

- \`request\` 上限 16000 字符。\`/brain/tasks\` 与 OpenAI 兼容入口**不维护多轮上下文**（每次独立执行）；需要多轮请用 \`/brain/sessions\`（上下文=每轮请求+最终结论，落库、重启可续；进行中一轮在重启时会丢结论，表现为一条未答请求）。
- 任务记录落在 CPM-o Desktop 本地库：任务早已收尾、或 CPM-o Desktop 重启之后，\`GET /brain/tasks/:id\` / \`/wait\` / \`/messages\` 照样查得到（终态快照与全部中间消息）。重启时还没收尾的任务会被收口为 \`failed\`（\`cancelReason=restart\`），不会续跑——拿到终态前请保留重试逻辑。
- 后台模型能调的工具（「设置 › 任务与工具」）、ReAct 轮数/超时（「设置 › 模型与端点 › 任务模型」）均由 CPM-o Desktop 管理界面配置，API 调用方不可覆盖。
- 结论以"可直接口播的一句话"为产出纪律；需要长文/结构化产物的场景请在 request 里明确说明格式要求。
- 停止任务：管理界面「任务」页可手动停止；API 侧暂不开放 stop（防误伤他人任务）。
`;

function renderDocsHtml(): string {
  // 极简样式化 Markdown 呈现（零依赖：转义后按行渲染标题/代码块/表格）
  const escaped = DOCS_MARKDOWN.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Brain 对外接口 · CPM-o Desktop</title>
<style>
:root{--ink:#221c2b;--ink2:#6b6377;--line:#e9e4f0;--accent:#0e7490;--bg:#fbfafd}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.7 "PingFang SC",-apple-system,sans-serif}
.wrap{max-width:860px;margin:0 auto;padding:32px 24px 64px}
pre{background:#f2f6f8;border:1px solid var(--line);border-radius:8px;padding:14px 16px;overflow-x:auto;
font:12.5px/1.6 "SF Mono",Menlo,monospace;white-space:pre-wrap;word-break:break-all}
h1{font-size:24px}h2{font-size:18px;margin-top:32px;border-top:1px solid var(--line);padding-top:20px}
blockquote{color:var(--ink2);border-left:3px solid var(--accent);margin:0;padding:2px 14px}
table{border-collapse:collapse;width:100%;font-size:13px;margin:10px 0}
th{color:var(--ink2);font-weight:500;text-align:left}
th,td{padding:6px 10px;border-bottom:1px solid var(--line)}
code{background:#eef4f6;border-radius:4px;padding:1px 5px;font:12.5px "SF Mono",Menlo,monospace}
.meta{color:var(--ink2);font-size:12px;margin-top:40px;border-top:1px solid var(--line);padding-top:12px}
</style></head><body><div class="wrap">
${markdownToHtml(escaped)}
<div class="meta">CPM-o Desktop · Brain-as-a-Service · Markdown 版 <a href="/api/v1/brain/docs.md">/docs.md</a> · AI 抓取 <a href="/api/v1/brain/llms.txt">/llms.txt</a></div>
</div></body></html>`;
}

/** 最小 Markdown → HTML（标题/代码块/表格/引用/行内 code/粗体；够文档用，零依赖）。 */
function markdownToHtml(markdown: string): string {
  const lines = markdown.split('\n');
  const out: string[] = [];
  let inCode = false;
  let inTable = false;
  const closeTable = (): void => {
    if (inTable) {
      out.push('</table>');
      inTable = false;
    }
  };
  for (const line of lines) {
    if (line.startsWith('```')) {
      closeTable();
      out.push(inCode ? '</pre>' : '<pre>');
      inCode = !inCode;
      continue;
    }
    if (inCode) {
      out.push(line);
      continue;
    }
    const inline = (text: string): string =>
      text
        .replace(/`([^`]+)`/g, '<code>$1</code>')
        .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
    if (line.startsWith('|')) {
      const cells = line.split('|').slice(1, -1).map((cell) => cell.trim());
      if (cells.every((cell) => /^-+$/.test(cell))) continue; // 分隔行
      if (!inTable) {
        out.push('<table>');
        inTable = true;
        out.push('<tr>' + cells.map((cell) => `<th>${inline(cell)}</th>`).join('') + '</tr>');
      } else {
        out.push('<tr>' + cells.map((cell) => `<td>${inline(cell)}</td>`).join('') + '</tr>');
      }
      continue;
    }
    closeTable();
    if (line.startsWith('# ')) out.push(`<h1>${inline(line.slice(2))}</h1>`);
    else if (line.startsWith('## ')) out.push(`<h2>${inline(line.slice(3))}</h2>`);
    else if (line.startsWith('### ')) out.push(`<h3>${inline(line.slice(4))}</h3>`);
    else if (line.startsWith('&gt; ')) out.push(`<blockquote>${inline(line.slice(5))}</blockquote>`);
    else if (line.startsWith('- ')) out.push(`<div>• ${inline(line.slice(2))}</div>`);
    else if (line.trim() === '') out.push('<br>');
    else out.push(`<p>${inline(line)}</p>`);
  }
  closeTable();
  return out.join('\n');
}
