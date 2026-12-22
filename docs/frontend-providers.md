# 前台模型多 provider（Gemini Live / Qwen-Omni Realtime / MOSS Live）

默认前台模型仍是 MiniCPM-o 5.5（`o5-adapter.dialect = semantic-v3`，行为不变）。除 MiniCPM-o 5.5 外，前台还可以切到三家带 function calling 的实时语音模型：

| provider（`o5-adapter.dialect`） | 模型（默认） | 连接地址（`backendWsUrl`） | 鉴权 |
| --- | --- | --- | --- |
| `gemini-live` | `models/gemini-4-live` | `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent` | 请求头 `x-goog-api-key` |
| `qwen-omni-realtime` | `qwen3.8-omni-flash-realtime` | DashScope `wss://dashscope.aliyuncs.com/api-ws/v1/realtime`；自建 / 兼容网关填同协议的地址 | `Authorization: Bearer` |
| `moss-live` | `moss-live-1.0` | ruiyu 官方 `wss://ruiyumaas.com/v1/realtime`（带 `?model=moss-live-1.0`；上游 `api.mosi.cn`） | `Authorization: Bearer`（`MOSS_API_KEY`） |

> 已有的 `gpt-live`（OpenAI GPT-Live，`/v1/live/sessions`，client 委派、前台没有工具）保持不变。

只改了前台模型这一层：后台 brain、工具 bridge、judge、题目 / 场景、指标、评测流程都不变。provider 层的位置：

- `packages/core/src/plugins/o5-adapter/wire-dialect.ts`：方言词表 `WIRE_DIALECTS`、`THIRD_PARTY_REALTIME_DIALECTS`、能力表 `DIALECT_CAPABILITIES`、工厂 `createWireCodec`；
- `wire-dialect-qwen-omni-realtime.ts`（`qwen-omni-realtime`）、`wire-dialect-gemini-live.ts`、`moss-live.ts`（`moss-live`）；
- `o5-adapter/index.ts`：配置项、连接 URL（`buildBackendUrl`）、鉴权头（`buildAuthHeaders` / `PROVIDER_TOKEN_ENV`）。

## 配置

和其它 `o5-adapter` 配置项一样，可以在设置页的「语音模型」配置里改，也可以写进统一配置文件（`CPM_CONFIG_FILE`，默认 `~/.cpm-harness/config.json`；评测实例用 `HARNESS_CONFIG_EXTRA` 同一套键）。改了下次连接生效。

| 键 | 说明 | 默认 |
| --- | --- | --- |
| `dialect` | 选 provider：`gemini-live` / `qwen-omni-realtime` / `moss-live`（MiniCPM-o 5.5 方言不变） | `semantic-v3` |
| `backendWsUrl` | WebSocket 地址（见上表）。留空 = 未配置 | `''` |
| `backendToken` | API Key。**只放配置中心或环境变量，不要写进配置样例、代码、日志、提交** | `''` |
| `providerModel` | 模型名（gemini / qwen），留空用上表默认值。qwen 会拼进地址 `?model=`（地址里已经写了 `model=` 就以地址为准）；gemini 写进 `setup.model`，不带 `models/` 前缀时会自动补上 | `''` |
| `mossModel` | MOSS 模型 ID，留空用 `moss-live-1.0`，拼进地址 `?model=`（地址里已写 `model=` 时以地址为准） | `moss-live-1.0` |
| `providerVoice` | 音色，留空用默认：gemini `Zephyr`、qwen `Tina`；MOSS 音色由服务端决定 | `''` |
| `providerInputTranscription` | 让服务端回传用户语音字幕，只落台账，会多一路转写计费 | `false` |
| `providerVadSilenceMs` | 服务端 VAD 判定说完所需的静音时长（ms），`0` = 服务端默认 | `0` |
| `geminiNonBlockingTools` | gemini：工具声明成 `NON_BLOCKING`，等后台的时候模型照常接话 | `true` |

MOSS 还复用已有的 `moss*` 项：`mossUser`、`mossMemoryScope`（URL `user` / 记忆范围）、`mossPersonaName`、`mossInstructions`（`session.update` 的 persona 与业务规则）、`mossVideoSource`（摄像头 `0x01` / 屏幕 `0x02`）。

system instructions 和工具面由 bridge 照常组装（任务提示词、运行时上下文、工具路由、委派纪律），codec 把 init 的文本段拼成 provider 的 instructions。MiniCPM-o 5.5 专属的内容不会下发给这三家：训练壳 `systemSegments`、参考音频、TTS prompt、checkpoint、unit_policy，以及 `[前台协议]` 双工协议段。超时沿用 `queueDoneTimeoutMs`：连上之后这么久没等到会话建立（`session.updated`+`media.configured` / `setupComplete`），就按超时报错。

**Key 的来源**按以下顺序取，取到第一个非空的为止（与 MiniCPM-o 5.5 同一条链，只在末尾多一级）：

1. 配置中心 / 配置文件里的 `o5-adapter.backendToken`；
2. 环境变量 `O5_BACKEND_TOKEN`；
3. 各家惯用的环境变量：gemini 读 `GEMINI_API_KEY` / `GOOGLE_API_KEY`，qwen 读 `DASHSCOPE_API_KEY`，moss 读 `MOSS_API_KEY`。

示例（占位符，不含真实 key）：

```jsonc
// ~/.cpm-harness/config.json（或 HARNESS_CONFIG_EXTRA）
{
  "o5-adapter": {
    "dialect": "gemini-live",
    "backendWsUrl": "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
    "providerModel": "models/gemini-4-live",
    "providerVoice": "Zephyr"
    // Key：export GEMINI_API_KEY=<your-key>（或在设置页填「后端鉴权 Token」）
  }
}
```

```jsonc
{
  "o5-adapter": {
    "dialect": "qwen-omni-realtime",
    "backendWsUrl": "wss://dashscope.aliyuncs.com/api-ws/v1/realtime",
    "providerModel": "qwen3.8-omni-flash-realtime",
    "providerVoice": "Tina"
    // Key：export DASHSCOPE_API_KEY=<your-key>；走自建 / 兼容网关时把地址换成网关的同协议地址，Key 用网关自己的
  }
}
```

```jsonc
{
  "o5-adapter": {
    "dialect": "moss-live",
    "backendWsUrl": "wss://ruiyumaas.com/v1/realtime",
    "mossModel": "moss-live-1.0"
    // Key：export MOSS_API_KEY=<your-key>（或在设置页填「后端鉴权 Token」；不要写进配置文件）
  }
}
```

设置页「测试连接」对这三家只做 WS 握手：不发 `session.update` / `setup` / `media.configure`，不开会话，不计费。就绪体检会检查地址和 Key 是否配好，不会再报 MiniCPM-o 5.5 专属的告警（比如 TTS Prompt 音频没配）。

## 语义映射（与现有 harness 对齐）

bridge 只认内部 semantic 事件，各家的差异都在 codec 里处理掉。

| harness 内部 | gemini-live | qwen-omni-realtime | moss-live |
| --- | --- | --- | --- |
| `session.init` | `{setup}`：model / voice / systemInstruction / `functionDeclarations`（`parametersJsonSchema`）/ outputAudioTranscription | `session.update`（beta：`modalities` / `voice` / `turn_detection`、嵌套 Chat 形状 tools；不发 tool_choice） | `attach_session` → `session.update`（persona / instructions / 扁平 `session.tools`，名字不合规跳过、`web_search` 改别名 `search_web`、最多 128 个） → `session.updated` → `media.mode(tagged-v1)` + `media.configure(playback:'server')` → `media.configured` → `video.state` / `mic_state` |
| 会话建立（放行音频） | `setupComplete` | `session.updated` | `session.updated` 与 `media.configured` 都成功（`session.created` 之后） |
| 上行音频（浏览器 16k PCM16 块，到了就发；1 秒 unit 不上 wire） | `realtimeInput.audio`（16k） | `input_audio_buffer.append`（16k） | tagged-v1 二进制帧：`0x00` + 20ms PCM16LE（640B+前缀），块按 640B 切帧，零头留待下一块 |
| `response.spoken.delta`（24k f32le） | `serverContent.modelTurn.parts[].inlineData` + `outputTranscription` | `response.audio.delta` / `response.audio_transcript.delta`（24k PCM16 转 f32le） | `response.audio.context` 后的二进制 48k PCM16LE；`output.transcript.*` 全文快照按 run_id 取新增后缀 |
| `spoken.end(turn_eos)` | `turnComplete` | `response.done` | `response.ended`（completed 且未被本地打断）；`response.done` 只用于补发工具调用，不是回合结束 |
| `spoken.end(listen)`（用户插话） | `interrupted` | 口播中出现 `input_audio_buffer.speech_started` | 服务端 VAD `input.speech.started` / `response.interrupted`；手动打断时本地抑制残余直到 `ended` |
| `response.tool_call.done` | `toolCall.functionCalls[]`（args 对象序列化） | `response.function_call_arguments.done`（同一 call_id 只出一次；name 缺失时从 `output_item.added/done` 补） | `response.function_call_arguments.done`；`response.done.response.output` 会重报同一调用，按 call_id 去重，别名换回原名 |
| `response.tool_call.aborted` | `toolCallCancellation.ids` | — | — |
| `input.tool_result`（回填） | `toolResponse`（`{result}`；NON_BLOCKING 时普通结论带 `scheduling: WHEN_IDLE`，`【忽略】` 带 `SILENT`） | `conversation.item.create(function_call_output)` + `response.create`（有 response 在进行时，推迟到它 `response.done` 之后再发；`【忽略】` 只闭合调用、不要求开口）。若工具调用之后服务端 VAD 已开始新一轮用户语音，旧 `call_id` 会被服务端判 `Unknown function call id`，回填改发 system 上下文消息（用户还在说话时不抢发 `response.create`，由 VAD 停顿后的自动回应带出结果） | `conversation.item.create(function_call_output)` 后紧跟 `response.create {response:{call_ids:[callId]}}`；两条都不带 `event_id`（服务端会判 `invalid_public_request`） |
| `input.interrupt`（打断） | 没有取消帧：本地丢掉本回合剩下的音频，直到 turnComplete / interrupted | `response.cancel`，并在本地丢掉剩下的音频 | 没有取消帧：本地抑制本回合残余音频 / 转写，收到 `response.interrupted` / `ended` 后发 `spoken.end(listen)` 解除上层抑制 |
| `input.standalone`（键入 / 通知 / 进度，需打开 `standaloneEnabled`） | `realtimeInput.text`；进度走 `clientContent(turnComplete=false)` | 键入/通知走 user `input_text` item + `response.create`；进度走 system `input_text` item（只进上下文，不发 `response.create`，避免回填后被当作用户新话轮抢答） | 不支持（方言不在 `DIALECTS_WITH_STANDALONE` 内） |
| 会话级错误 | WS close code + reason（由 ws-client 上抛）；顶层 `error` 帧 → closed | `session.updated` 之前的 `error` → closed（原文照传）；之后的只落台账 | 顶层 `error`（字符串或对象）、`session.updated` / `media.configured` 的 error、`session.closing` → `session.closed`（media 失败 reason `media_configure_failed`，配置失败前绝不推二进制） |

能力（`DIALECT_CAPABILITIES`）：`foregroundTools=true`（工具面照常随 init 下发，委派协议照常拼），`forceListen=false`（打断走 `input.interrupt`，不起开口兜底），`narratesBackfill=false`（委派结论与 MiniCPM-o 5.5 一样包口播指令），`video=false`（gemini/qwen）/ `video=true`（moss，tagged-v1 摄像头 / 屏幕 JPEG），`rotation=false`，`o5Recipe=false`。

## 已知差异 / 限制

- **视频**：gemini / qwen 目前只接音频，视频意图会按纯语音建连，并照常提示「不支持视频」；MOSS 支持摄像头 / 屏幕 JPEG 上行（`mossVideoSource`），但仍不做会话切换。
- **会话切换（rotation）**：三家都不支持。长会话受各家自身的会话时长和上下文上限约束（例如 Gemini Live 会发 `goAway`，目前只落台账；MOSS 会发 `session.closing`，译成会话关闭）。
- **会话内工具热更新**（`input.tool_definition` / `liveToolUpdateEnabled`）：不支持，新工具下一次会话生效。
- **Gemini 打断**：Live API 没有让客户端取消当前回答的帧。用户点「打断」时只在本地静音，服务端那一轮会继续生成到结束。服务端 VAD 判断出用户插话（`interrupted`）时会正常让位。
- **MOSS 打断**：同样没有取消帧，手动打断只做本地抑制；服务端 VAD 插话会发 `response.interrupted` 正常让位。MOSS 工具名规则更严（`/^[A-Za-z_][A-Za-z0-9_]{0,63}$/`，最多 128 个），保留名 `web_search` 下发时改 `search_web`；不合规 / 超限工具会被跳过。
- **Gemini NON_BLOCKING**：`models/gemini-4-live` 实测可用。若哪个模型不支持这个字段，就关掉 `geminiNonBlockingTools`，改成阻塞式：后台回填之前，模型不会接新话。
- **Qwen 回填与用户插话**：DashScope 会把旧音频回合的 pending `call_id` 作废；codec 以服务端 `speech_started` 作为新音频回合边界，跨回合回填改走 system 上下文消息，避免 `function_call_output` 被拒后结果丢失。
- **MOSS 地址与上游**：默认直连 ruiyu `wss://ruiyumaas.com/v1/realtime?model=moss-live-1.0`（上游 `api.mosi.cn` `moss-live-1.1`）；可通过 `backendWsUrl` 覆盖。地址里已写 `model=` 时以地址为准。
- **用户字幕**：委派原文由前台模型自己写进 `delegate_task.message`（function calling），不依赖服务端转写；`providerInputTranscription` 只用于留痕。
- **用量指标**：各家的 usage 帧（`response.done.usage` / `usageMetadata`）只落 wire 台账，没有换算成 `model_metrics` 里的秒数。
- **上下文估计 / `/v1/info` 探测、音色库、原生配方**：这些是 MiniCPM-o 5.5 专属，对三家不生效。
- **设置页**：已保存端点的词表认这三个方言（MOSS 默认端点为 ruiyu，旧 `api.mosi.cn` 地址仍可反推识别）；「前台语音模型」编辑器的服务商下拉内置 `omni` / `gpt-live` / `moss-live` / `gemini-live` / `qwen-omni-realtime` 五个预设：选中 Gemini Live / Qwen-Omni Realtime 后预填官方地址、对应协议、默认模型与音色（Gemini Live：`models/gemini-4-live` / `Zephyr`；Qwen-Omni Realtime：`qwen3.8-omni-flash-realtime` / `Tina`），保存条目时模型名 / 音色分别写进 `o5-adapter.providerModel` / `providerVoice`。provider 在配置里或「后端方言」下拉里选。

## 测试

- 单元测试：`packages/core/test/wire-dialect-frontend-providers.test.ts`，覆盖三家配置切换、参数校验、URL / 鉴权头、init 帧、音频上下行、工具调用与回填、打断 / 插话、错误语义；`packages/core/test/moss-live.test.ts` 覆盖 MOSS 握手门控、工具别名 / 去重、tagged-v1 音频切帧、手动打断抑制、`session.closing` 与真实 `O5WsClient` 本地 ws 桩集成。
- 集成测试：`packages/core/test/o5-adapter-frontend-providers.test.ts`，用真实 O5WsClient 连本地 ws 桩，检查三家鉴权头、门控、工具回填、打断、MOSS 二进制 tagged-v1 音频与 media 握手失败，以及 Gemini 的二进制帧。
- bridge 测试：`packages/core/test/interaction-bridge-frontend-providers.test.ts`，三家各跑一遍，检查工具面下发、MiniCPM-o 5.5 协议段与配方不混入、委派回填、打断。
- 真实冒烟（2026-12-17，每家 1 次短会话：文本触发 `delegate_task` → 回填 → 口播收尾）：
  - `gemini-live`（Google 官方，`models/gemini-4-live`）：通过。setup（`parametersJsonSchema` + `NON_BLOCKING`）被接受，收到 toolCall，toolResponse（`WHEN_IDLE`）之后模型带音频转述，收到 turn_eos。
  - `qwen-omni-realtime`（经兼容网关，`qwen3.8-omni-flash-realtime`）：通过。session.updated 之后收到 function_call，回填后模型带音频转述，收到 turn_eos。
  - `moss-live`（ruiyu 直连，`moss-live-1.0`）：通过。真音输入、`delegate_task` → 真实 brain → 回填 → 口播（显式要求委派时触发，自然天气提问模型倾向直接作答）、手动 / 语音打断、断线重连、错误 key 401 路径均通过；上行 tagged-v1 音频、下行 48k→24k 音频 0 协议错误帧。
