# 模型可见文案台账

这张表记的是**既是界面展示文案（或用户自己填的内容）、又会进模型输入**的那批串：改它的人以为自己在改
一句提示语、一个展示名、一段帮助文字，实际上同时改掉了发给语音模型（MiniCPM-o 5.5 `session.init` 的
`system.tools` / task 段）或后台任务模型（ReAct 每轮的 tools / 工具结果）的输入。

## 为什么这类改动最危险

**前台不会报错。** 类型不红、测试不红（除非专门钉过）、界面照常渲染、日志干净，用户也看不出来；
唯一变了的是模型拿到的东西。表现出来是几周后「它怎么不调这个工具了」「怎么开始念内部标记了」
「怎么把档位名说错了」，而那时谁也想不起来是哪一次「改文案」引起的。

0.2.60 的实例（记录在 `docs/multiplatform.md` 的 0.2.60 章「`c0bc7b4e`」一条）：

- `0e9cb217` 为了后台网关兼容（某个 OpenAI 兼容网关对带 `strict` 的工具定义回 400
  `upstream_rejected`）删掉了 `WEB_SEARCH_TOOL_DEFINITION` 的 `strict: true`；
- 但这个常量被 `interaction-bridge` 原样放进了 `DEFAULT_FOREGROUND_TOOLS`，**等于顺带改了前台 MiniCPM-o 5.5
  `session.init` 的 `system.tools`**，而 MiniCPM-o 5.5 是按带 `strict` 的训练侧 `tool_description` 训的；
- 前台一切正常、一个错误都没有。是 `foreground-prompt-{training-doc,locales}` 那 6 条逐字节用例把它拦下来的；
- 修法 `c0bc7b4e`：前台那份恢复 `strict: true`，另派生 `WEB_SEARCH_TOOL_DEFINITION_RELAXED` 给后台，
  两份共用同一 `description` / `parameters`，不会各自漂移。

## 进模型的三条路

读这张表时先认清一个串走的是哪条路，改动的影响面完全不同：

1. **工具定义**（`description` / 参数 `description` / `enum`）→ 前台进 `session.init` 的
   `system.tools`（MiniCPM-o 5.5 的 checkpoint 敏感面，§14.10 工具面固定），后台进每一轮 chat 的 tools。
   其中几个工具的 `definition` 是 **getter、每轮现算**，所以库里的数据变化不用重启就能进下一轮模型输入。
2. **工具结果**（`BrainToolResult.spoken`）→ 作为 tool 消息回给模型，模型再据此口播。
   「写给用户看的帮助文字」出现在这里时，它其实是先给模型看的。
3. **任务正文 / mailbox 追加**（`【画布事件】…` 这类）→ 下一轮 ReAct 直接读到。

## 台账

行号按 `release/0.2.62`（`9e658f19` 之后）这一棵树；行号会漂，认准后面那个锚（常量名 / 函数名）。
「有测试钉着」列里带 `model-visible-text.test.ts` 的，是专门为这张表写的守卫用例，
它钉的是**耦合存在**（这个串会流到模型输入里），不是文案内容——改文案不该让它变红，拆掉链路才该。

### 1. 前台与后台共用的 `*_TOOL_DEFINITION` 常量 ★最高危

| | |
|---|---|
| 串 | `WEB_SEARCH_TOOL_DEFINITION`（`description` / `parameters` / `strict`） |
| 在哪 | `packages/core/src/plugins/brain/center-tools.ts:375`；放宽版 `WEB_SEARCH_TOOL_DEFINITION_RELAXED` 在 `:418` |
| 怎么进模型 | 前台：`packages/core/src/plugins/interaction-bridge/index.ts:596`（`DEFAULT_FOREGROUND_TOOLS` 里直接列这个常量）→ `composeForegroundPrompt` → MiniCPM-o 5.5 `session.init` 的 `system.tools`。后台：`createWebSearchTool` 用的是派生出来的放宽版（不带 `strict`） |
| 改它会发生什么 | 改这个常量 = 同时改前台 MiniCPM-o 5.5 的工具面。MiniCPM-o 5.5 按训练侧 `tool_description` 逐字节训过，少一个 `strict`、多一句话都可能让它换行为，而前台不会报任何错。反过来，只给前台改、让后台那份自己抄一遍，两份就会各自漂移 |
| 有测试钉着 | 有。`foreground-prompt-training-doc.test.ts`（与训练侧 `tool_description.json` 逐字节）、`foreground-prompt-locales.test.ts`（中文基线夹具）；`model-visible-text.test.ts` 第 1 组钉共用关系本身（前台那份 == 这个常量、必须带 `strict`、放宽版只去掉 `strict` 且 `parameters` 是同一个对象） |

同一类还有（都在 `DEFAULT_FOREGROUND_TOOLS`，`interaction-bridge/index.ts:590` 起）：
`SHOW_CARD_TOOL_DEFINITION`（`packages/protocol/src/show-card-tool.ts`）、
`CALCULATE_TOOL_DEFINITION`（`brain/calculate-tool.ts`，前台另派生一份换描述）、
`MAP_SEARCH_TOOL_DEFINITION`、`RETRIEVE_MEMORY_TOOL_DEFINITION`、`TAKE_PHOTO_TOOL_DEFINITION`、
`READING_COMPANION_TOOL_DEFINITIONS`。**凡是前后台都要用、而两边模型不是同一个的，一律派生而不是改原件**，
派生时共用 `description` / `parameters` 的引用（照 `WEB_SEARCH_TOOL_DEFINITION_RELAXED` 的写法）。

### 2. 子智能体档位名（用户自己起的） ★高危

| | |
|---|---|
| 串 | 档位名，如 `claude` / `codex`，以及用户在「能力」页 › 子智能体 › 设置（档位覆盖）里新增的自定义档位名（`agentProfileSchema`，键名随用户起） |
| 在哪 | 配置 `agent-runner.profiles` 的键；合并逻辑 `packages/core/src/plugins/agent-runner/profiles.ts` 的 `effectiveAgentProfiles` |
| 怎么进模型 | 四处，全是 `description` / `enum`：① `run_agent` 的描述「可用档位：…」（`agent-runner/report.ts:99` `runAgentToolDescription`，经 `agent-runner/index.ts:339` `toolDescription()`）与 `profile` 参数的 `enum`（`brain/tools.ts:557`，`defaultProfile` 名字也在 `:556` 的描述里）；② `agent_status` 的 `profile` 参数描述「现有档位：…」（`brain/agent-tools.ts:137`）；③ `scan_local_agents` 同款（`brain/agent-tools.ts:283`）；④ coding 前台的 `delegate_task` 多一个 `agent` 参数，`enum` = 全部档位名、描述里是 `name=label` 对（`interaction-bridge/index.ts:536` `withDelegateAgentParam` + `coding-agent/index.ts:512` `delegateAgentChoices`）——**这一处直接进 MiniCPM-o 5.5 `session.init`** |
| 改它会发生什么 | 这些 `definition` 都是 getter、每轮现算，所以用户新增一档，下一轮模型输入里就多一个名字——**用户填的内容原样进模型输入，不转义不裁剪**。反过来，如果谁把这几处的拼接删了（嫌描述太长），模型就不知道有哪些档位，只会猜 `claude`；④ 那一处还违背「工具面固定」的训练约束，所以只在 coding 前台会话、`coding-agent.delegateAgentParam` 打开时才加 |
| 有测试钉着 | 部分。`brain-agent-tools.test.ts` 钉了别名与几句关键措辞、`delegate-agent-param.test.ts` 钉 ④；`model-visible-text.test.ts` 第 3 组钉「自定义档位名确实出现在 ①②③ 里」 |

### 3. 子智能体驱动的 `label` / `installHint` ★高危

| | |
|---|---|
| 串 | 每个驱动的展示名与安装提示，如 `label: 'Claude Code'`、`installHint: 'npm i -g @anthropic-ai/claude-code（或 brew install claude-code），然后运行一次 claude 登录'` |
| 在哪 | `packages/core/src/plugins/agent-runner/drivers/` 各文件：`claude.ts:311/314`、`codex.ts:171/174`、`grok.ts:39/42`、`opencode.ts:109/112`、`openhands.ts:99/102`、`dsh.ts:91/94`、`generic.ts:45/48`；字段声明在 `drivers/types.ts:49/55` |
| 怎么进模型 | `gateway.ts:82` 把 `driver.installHint` / `driver.label` 原样放进 `AgentCliStatus`（`runner.ts:230` 同），`status-report.ts:80` 的 `unavailableReason` 把它拼成「本机没找到 `<binPath>`（`<installHint>`）」，经 `profileLine` 进 `agent_status` 的结果正文 → 模型 → 口播。另一条：`run-support.ts:76` 把它拼进 `run_agent` 的失败结果 |
| 改它会发生什么 | 这是**设置页上给用户看的安装指引**，同时是模型转述的素材。写成口语化的废话（「去装一下吧」），模型就没法告诉用户怎么装；写得太长会挤占 `agent_status` 6 KB 的结果预算（`AGENT_STATUS_MAX_BYTES`，`flatClip(reason, 120)` 还会截断）。**注意分支**：claude / codex 走 ACP 适配器时 `installHint` 被 `gateway.ts:65` 换成适配器口径的一句（随本机有没有缓存而变），驱动常量那份用不上 |
| 有测试钉着 | 有。`model-visible-text.test.ts` 第 4 组：驱动常量 → `AgentCliStatus`（非适配器分支）、`AgentCliStatus` → `agent_status` 正文，两段分开钉 |

### 4. 画布收藏模板名（用户自己起的） ★高危

| | |
|---|---|
| 串 | 用户收藏画布时起的模板名（`favorite_canvas` 的 `name`，或用户在画布区自己命名） |
| 在哪 | 落库 `canvas_templates.name`（`packages/core/src/plugins/canvas/index.ts:346` `favorite`）；取出来拼成提示 `:454` `templateHints()`（最多 10 条，`TEMPLATE_HINT_LIMIT`，格式 `tpl:<id>=<名字>`，`、` 连接） |
| 怎么进模型 | `canvas/index.ts:641` 起 `show_canvas` 的 `definition` 是 **getter**，每轮 `BrainToolExecutor.definitions()` 现算，把 `templateHints()` 拼进 `description` 尾部（`:653`）。所以**用户起的名字逐字进后台模型每一轮的工具定义** |
| 改它会发生什么 | 删掉这段拼接，模型就不知道有哪些收藏模板，只会用预设或重新写 custom 代码（复用失效）。放开条数上限会让描述随库增长、吃 token。名字本身不转义：这是一条用户内容 → 模型输入的通路，改相关代码时要意识到它 |
| 有测试钉着 | 有。`canvas-center.test.ts:253` 有一条顺带断言；`model-visible-text.test.ts` 第 2 组钉「任意名字逐字进描述」+「getter 每轮现算（再收藏一个，重读同一个 getter 能看到）」 |

### 5. 画布标题 → 任务正文

| | |
|---|---|
| 串 | 用户（或模型）给画布起的 `title`，拼进 `【画布事件】画布「<title>」（canvas_id=…）：<action> …` |
| 在哪 | `packages/core/src/plugins/canvas/index.ts:339` |
| 怎么进模型 | 用户在画布上操作 → REST 上行 → 归属任务的 brain mailbox，作为任务正文追加，下一轮 ReAct 直接读到（开关 `canvas.mailboxEventsEnabled`，`:67/83`，缺省开）。`show_canvas` 的结果口播里也带标题（`:684`） |
| 改它会发生什么 | `【画布事件】` 是内部标记（同 `【忽略】` / `【追加指令】` 口径），前台不念标记本身；改这个前缀要同步改提示词里讲它的地方（`show_canvas` 描述 `:652` 就写着「用户操作会以【画布事件】追加进本任务」） |
| 有测试钉着 | 部分（`canvas-center.test.ts` 的 mailbox 回流用例）。本轮没加专门守卫 |

### 6. `claimed-actions` 的 `label`

| | |
|---|---|
| 串 | 「说做了没做」守卫的每条 `label`，如 `'打开文件 / 网页（open_path）'`、`'写好（file_write 写成文件，或 publish_content_block 登记成内容卡片）'` |
| 在哪 | `packages/core/src/plugins/brain/claimed-actions.ts:31` 起的 `CLAIMED_ACTION_GUARDS`（每条一个 `label`） |
| 怎么进模型 | `unmetClaimedActions()` 把命中的 label 拼成补轮尾注（`【系统】你的结论说已经…，但本任务里没有成功调用过对应工具。现在就去做…`），brain 作为额外一轮的输入发给任务模型 |
| 改它会发生什么 | label 读起来像「给人看的说明」，其实是**给模型的指令里点名的东西**：写得含糊，模型不知道该调哪个工具，补的这一轮就白补了（这一轮是真花 token 的）。label 里点名工具名（`open_path` 等）是有意的 |
| 有测试钉着 | 部分。`dialog-review-1010.test.ts` 钉了行为与一两个 label 子串、`brain-map-tool.test.ts` 钉了上屏那条的兑现口径。本轮没加「每条 guard 的 label 都进尾注」的通用守卫 |

### 7. 故意保持中文的协议标记 ★不许翻译

| | |
|---|---|
| 串 | `【忽略】`、`后台任务已取消。`（另有 `「已备好内容卡片」`，见下） |
| 在哪 | 单一来源：`PIPE_IGNORE_ACK = '【忽略】'`（`packages/core/src/plugins/brain/reply-routing.ts:24`）、`TASK_CANCELLED_BACKFILL_NOTICE = '后台任务已取消。'`（`brain/task-stop.ts:49`） |
| 怎么进模型 | 两头都进：① **运行时真的按这个字面量回填**（`interaction-bridge/index.ts` 的 `backfillAllPipes` / `closeTaskPipes` 等处），小脑按原文识别；② **提示词里引用这串原文**——中文 `DEFAULT_DELEGATION_CONTRACT`（`interaction-bridge/prompts.ts:89/90`）、英文 `DEFAULT_DELEGATION_CONTRACT_EN`（`prompts-en.ts:37/38`）、`FOREGROUND_DELEGATION_PROTOCOL_EN`（`prompts-en.ts:70`）、coding 前台中英两份（`coding-agent/foreground-prompt.ts:157/188`）|
| 改它会发生什么 | **翻译了就断协议**：提示词说「收到 `[ignore]` 时静默」，运行时回填的却是 `【忽略】`，模型会把标记念出来（或把取消说成结论）。英文会话里这两串也保持中文——这是唯一的例外，由前台多语种测试的 `CJK_MARKER_WHITELIST` 认领（`packages/core/test/prompt-locale-harness.ts:98`）：英文提示词 / 英文工具描述里出现任何别的 CJK 都会被 `hasCjkOutsideMarkers` 判红 |
| 有测试钉着 | 有。`foreground-prompt-locales.test.ts` / `prompt-language-session.test.ts` / `tool-locale.test.ts` 用白名单判「英文面不许有别的中文」；`coding-foreground-prompt.test.ts:19` 按字面量核对 coding 提示词；`model-visible-text.test.ts` 第 5 组钉「两个常量仍是中文原文 + 被白名单认领 + 中英提示词引用的都是常量原文」 |

`「已备好内容卡片」`（白名单第三条）**没有单一来源**，是 4 处字面量各写各的：
`brain/content-block-tools.ts:178`（生成提示）、`protocol/show-content-block-tool.ts:92`（回填尾部提示）、
`protocol/show-card-tool.ts:232/244`（`show_card` 描述里讲怎么用这个提示）。改其中一处就会对不上，
建议后续抽成常量；本轮没动。

### 8. 子智能体口语别名表

| | |
|---|---|
| 串 | `cloud code / CloudCode / 克劳德扣的 → Claude Code（claude）；CloudX / code X / codecs / 扣得克斯 / 寇德克斯 → Codex（codex）；…` |
| 在哪 | `packages/protocol/src/agent-aliases.ts` 的 `AGENT_PROFILE_ALIASES`，拼串在 `:65` `agentAliasDescription()` |
| 怎么进模型 | 整段拼进 `agent_status`（`brain/agent-tools.ts:130`）与 `scan_local_agents`（`:277`）的 `description`；同一张表另一头给 `resolveAgentProfileAlias` 做入参归一 |
| 改它会发生什么 | 别名既是「告诉模型用户可能这么说」，也是执行侧的归一依据，一张表两头用——删一个别名，语音转写成那个词时模型照样会填、但归一失败报「不认识的档位」 |
| 有测试钉着 | 有（`brain-agent-tools.test.ts:129/169/225` 按别名逐个核对） |

### 9. 已审核的前台扩展工具（第三方内容进 `session.init`）

| | |
|---|---|
| 串 | 扩展工具的 `name` 与整段 `description`（来源：用户 / 第三方注册的工具，经审核 active + 三层开关 frontend 层） |
| 在哪 | `packages/core/src/plugins/tool-registry/index.ts:513` `frontendDefinitions()` |
| 怎么进模型 | 直接并进前台工具面（`interaction-bridge/index.ts:7009`），并在工具路由里多一句「可按工具 description 调用已审核的前台扩展工具：`{tools}`」（`foreground-segments.ts:155` `DYNAMIC_TOOLS_HINT` / `prompts-en.ts:131` 英文版），`{tools}` 换成工具名列表 |
| 改它会发生什么 | 这是**外部内容进 MiniCPM-o 5.5 `session.init`** 的通路，也是「工具面固定」训练约束的缺口；审核那一关是唯一的闸 |
| 有测试钉着 | 部分（`tool-registry.test.ts` / `foreground-tools.test.ts` 的开关与路由用例）。本轮没加守卫 |

### 10. 子智能体运行失败 / 未知档位的说明文字

| | |
|---|---|
| 串 | `未找到 <驱动名> 可执行文件：<binPath>（<installHint>；或在「能力」页 › 子智能体 › 设置（档位覆盖） 修改该档位 binPath）。`、`未知 agent 档位：<name>（已启用：…；「能力」页 › 子智能体 › 设置（档位覆盖） 可新增）`、`agent 档位未启用：<name>（「能力」页 › 子智能体 可开启）` |
| 在哪 | `packages/core/src/plugins/agent-runner/run-support.ts:76`、`agent-runner/index.ts:356/358` |
| 怎么进模型 | 作为 `run_agent` 的结果（`AgentRunResult.error`）回给任务模型，模型据此告诉用户怎么办 |
| 改它会发生什么 | 这几句里的界面路径（「能力」页 › 子智能体 › 设置）是模型转述给用户的唯一指引；改了界面结构却没改这里，模型会把用户指到不存在的地方去 |
| 有测试钉着 | 部分（`agent-runner.test.ts` 的失败路径）。本轮没加守卫 |

## 改这类串之前的自查清单

1. **这个串会进模型输入吗？** 顺着三条路查一遍：它在某个工具的 `description` / 参数 `description` /
   `enum` 里吗？在某个 `BrainToolResult.spoken` 里吗？会被追加进任务正文 / mailbox 吗？
   不确定就 `grep` 这个常量名，看调用点里有没有 `definition` / `spoken` / `mailbox` / `send(`。
2. **它是前台的、后台的，还是两边共用的？** 共用的最危险：前台面对 MiniCPM-o 5.5（训练侧 `tool_description` 逐字节
   敏感、工具面固定），后台面对任意 OpenAI 兼容网关。**只给一边改，就派生一份，别改原件**，
   派生时共用 `description` / `parameters` 的引用，免得两份各自漂移（`WEB_SEARCH_TOOL_DEFINITION_RELAXED` 是范本）。
3. **它是协议标记吗？**（`【忽略】`、`后台任务已取消。`、`【画布事件】`、`【后台提问】`…）
   是的话：改字面量要同时改「运行时产生它的地方」和「提示词里讲它的地方」（中英两份、coding 两份），
   中文标记在英文提示词里**保持中文**，并同步 `prompt-locale-harness.ts` 的 `CJK_MARKER_WHITELIST`。
4. **动的是前台提示词 / 前台工具定义吗？** 那是 checkpoint 敏感面：先跑
   `npx vitest run test/foreground-prompt-training-doc.test.ts test/foreground-prompt-locales.test.ts`，
   它们与训练侧夹具逐字节比对。真要改，和训练侧对齐后换夹具，别放松断言。
   改默认提示词还要把被换掉那版的指纹加进 `HISTORICAL_DEFAULT_FINGERPRINTS`（见 `docs/architecture.md` 的 prompt-freshness 一条）。
5. **这个串里会不会混进用户 / 第三方填的内容？**（档位名、画布模板名、扩展工具描述…）
   那它每轮都在变，不要假设它是常量，也不要假设它短；注意结果预算（`AGENT_STATUS_MAX_BYTES` 等）和条数上限。
6. **加完之后给它加一条守卫。** 钉「耦合存在」（这个串会流到模型输入里 / 这两份同源），
   不要钉文案内容——否则每次改文案都得同步改测试，久了就会被人直接改绿。范本在
   `packages/core/test/model-visible-text.test.ts`，并回来更新这张表。
