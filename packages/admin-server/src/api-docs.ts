/**
 * 管理面 /api/v1 接口说明（自述文档路由：GET /docs 与 /docs.md，免鉴权）。
 * 面向"同机/内网调用管理面"的人与脚本：重点写清新能力组（画布/模板），常用组给一览表，
 * 全量以 routes.ts 为准。对外（跨服务）委派能力另见 /api/v1/brain/docs（Bearer 鉴权）。
 * 「设置 › 开发者 › 接口文档」渲染的就是本文（GET /docs.md → MarkdownText）。
 */

export const ADMIN_API_DOCS_MARKDOWN = `# CPM-o Desktop 管理面接口（/api/v1）

> 本页免鉴权（管理面默认只监听本机端口，安全边界=谁能访问该端口）。HTML 版：\`/api/v1/docs\`；本文即 \`/docs.md\`。
> **对外委派 API**（给其他服务/脚本的 Brain-as-a-Service，Bearer 鉴权）另见 [\`/api/v1/brain/docs\`](/api/v1/brain/docs)。

## 约定

- 前缀 \`/api/v1\`，返回统一壳 \`{"code":0,"msg":"ok","data":…}\`（code≠0 时 msg 为人话错误）。
- 实时推送两条 WS：\`/ws\`（管理事件信封 \`{type,data}\`：\`prompt.event\` / \`canvas.event\` / \`metrics.event\` / \`delegation.event\` / \`topology.update\` / \`interaction.state\`——最后一个是语音会话归属汇总 \`{active, sessionId?, title?, startedAt?}\`，当前值另有 \`GET /interaction/live\`，桌宠页据此判断会话是否在主面板里进行）；\`/ws/interaction\`（语音会话双工帧，契约见 \`@cpmo/protocol\` interaction.ts）。另有会话外感知音频通道 \`/ws/perception\`（桌宠「喊名字开始对话」：上行二进制 16kHz PCM16 只喂唤醒词引擎，下行 \`perception.ready\` / \`perception.wake\`，契约见 \`@cpmo/protocol\` perception.ts）。
- 能力由 core 网关注入：对应插件未装配时相关路由返回 503 并指路。

## 交互画布（canvas）

后台模型 \`show_canvas\` 产出的富交互面（图表/选择/自定义沙盒页）。下行走 \`/ws\` 的 \`canvas.event\` 推送 + 挂载时 GET 回灌；用户操作走 REST 上行。实例落 \`canvas_instances\` 表（历史会话/重启后可查）。

| 方法与路径 | 说明 |
|---|---|
| \`GET /canvas?sessionId=\` | 画布实例列表（缺省=近 200 张全量；带 sessionId=该会话全量，历史会话可查） |
| \`POST /canvas/:id/event\` | 用户操作上行，body \`{"action":"select","payload":…,"final":true?}\`；action=submit/final=true 置画布 submitted 并定格；事件按归属任务进后台 mailbox |
| \`POST /canvas/:id/favorite\` | 收藏画布为模板，body \`{"name"?}\`（画布本就来自模板时返回既有记录） |
| \`GET /canvas/templates\` | 收藏/官方模板列表（含完整渲染源代码与数据示例） |
| \`POST /canvas/templates\` | 手建模板 \`{"name","source":{kind:"preset"|"custom",…},"dataExample"?}\`（dataExample 空=免数据自足画板） |
| \`PUT /canvas/templates/:id\` | 编辑模板（name/source/dataExample 任意子集） |
| \`DELETE /canvas/templates/:id\` | 删除模板（官方模板可删，恢复见下） |
| \`POST /canvas/templates/restore-official\` | 一键恢复官方模板 \`tpl_official_*\`（补回被删、覆盖被改，usage 保留） |
| \`POST /canvas/debug-show\` | 调试直入：不起后台模型压一张画布走全链路（body 同 show_canvas 参数 + \`session_id\`/\`task_id\` 可选） |

## 内容块（content-blocks：大段代码 / 文件编辑 / 长文卡片）

| 方法与路径 | 说明 |
|---|---|
| \`GET /content-blocks/:blockId\` | 按块号取单块（\`blk_<n>\`） |
| \`GET /content-blocks?sessionId=\` | 该会话的内容块（创建序） |
| \`GET /content-blocks?toolCallId=\` | 按前台工具调用反查（「编号与 Tool Call ID 绑定」的正查） |
| \`GET /content-blocks?taskId=\` | 该委派任务的内容块（创建序） |

下行帧 \`content.block\` 随会话 WS 推送（只到发起展示的那条连接），这里补历史反查：
页面刷新、换设备、回看历史会话都靠它。契约详见 \`@cpmo/protocol\` content-block.ts。
展示由前台模型调 \`show_card\`（顶层 \`tool_call_id\` 填产出该块的 delegate_task 调用 id）触发（\`o5-adapter.contentBlockEnabled\`，默认关）。

画布 spec 要点：\`template\`（\`preset\` 四型 selection/bar/pie/line ｜ \`custom\` 代码 ｜ \`tpl:<id>\` 模板引用，服务端展开）与 \`data\` 分离——复用模板只换 data；\`dataVersion\` 只随 show/update 递增（用户操作不动它）。契约详见 \`@cpmo/protocol\` canvas.ts。

\`\`\`sh
# 压一张柱状图（预设模板）看全链路
curl -s -X POST $BASE/api/v1/canvas/debug-show -H 'Content-Type: application/json' \\
  -d '{"template":"bar","title":"演示","data":{"points":[{"label":"A","value":3},{"label":"B","value":5}]}}'
\`\`\`

## 授权 / 提问（prompts）

后台干活要用户拍板时的弹卡（授权门 / ask_user 提问）。

| 方法与路径 | 说明 |
|---|---|
| \`GET /prompts?sessionId=\` | 待回应队列 |
| \`POST /prompts/:id/respond\` | 回应 \`{"decision":"once|session|deny"}\`（授权）或 \`{"values":[…],"freeText"?,"defer"?}\`（提问） |

## 前台工具与提示词

| 方法与路径 | 说明 |
|---|---|
| \`GET /tools/foreground\` | 前台工具目录：固定内建（\`source=builtin\`）+ 热注册投影到前台的（\`dynamic\`）+ 档位 full 的前台直调（\`direct\`，带 \`brainSource\` / \`mcpServer\` / \`needsAuthorization\`；解析不到的名字 description 为空）；名称、最终启用状态、MiniCPM-o 5.5 原生开关键、description 与参数 Schema |
| \`GET|PUT /tools/foreground-direct\` | 前台直调清单 \`{profile:"full", tools, fileLocked}\`（日常会话 = 档位 full 的 frontendTools）；PUT \`{"tools":[…]}\` 整体替换，新会话生效。名字须在任务模型工具面里、且当前权限档位下不需授权（直调不经授权卡）——不过关 400 并列出名字与原因；去重后最多 32 个；\`interaction.profiles\` 由配置文件提供时 400 |
| \`GET /tools/brain\` | 后台 ReAct 真实工具目录与当前可用性；MCP 工具带 \`mcpServer\`（server 名原文）/ \`mcpTool\`（原始工具名），全部工具带 \`needsAuthorization\`（当前权限档位下调用前是否弹授权卡）与 \`parameters\`（模型实际看到的入参 JSON Schema，deferred 工具也带；定义里没写的缺省）；被三层开关后台层关掉时 \`availability.config\` 指向 \`tools.switchOverrides\` |
| \`GET /tools/dynamic\` | 动态工具目录与审核状态 |
| \`GET /tools/switches?names=a,b\` | 三层开关批量读（名字逐个 encodeURIComponent 后用逗号拼接；空 → \`[]\`；语义同逐个 GET） |
| \`PUT /tools/switches\` | 三层开关批量写 \`{"entries":[{"name","frontend","background","skill"}]}\`：一次配置写入、一条 config_history；\`tools.switchOverrides\` 由配置文件提供时 400 |
| \`GET|PUT /tools/:name/switches\` | 前台 / 后台 / skill 三层独立开关 |
| \`GET|PUT /tools/:name/description\` | 模型可见工具提示词 override；PUT \`{"description":""}\` 恢复代码默认值 |
| \`GET /interaction/prompt-preview\` | 预览下一会话的 System Segments、任务模板、变量值、最终提示词和实际启用工具；可传 \`timezone\` / \`locale\` / \`utcOffsetMinutes\`；\`surface=coding\` 按 coding 前台会话预览（coding 专用提示词、只有 delegate_task）。\`locale\` 决定提示词语种（返回 \`promptLanguage\`：zh-* → 中文、en-* 与无对应提示词的语言 → English、命中自定义语种 → 该语种；缺省中文），任务提示词 / 委派纪律 / 固定段 / 工具描述都按它取，\`toolDescriptions\` 是最终下发的工具描述 |
| \`GET /interaction/prompt-languages\` | 可选提示词语种 \`[{locale, label, builtin, base}]\`：内置中文（zh-CN）/ English（en-US）在前，\`interaction.customPromptLanguages\` 里合法的按配置顺序在后；开始页把所选语种的 \`locale\` 作为 \`session.start.options.locale\` 发来 |

\`interaction.taskPrompt\`（以及 \`taskPromptEn\`、自定义语种的 \`taskPrompt\`）支持变量：\`{{session_id}}\`、\`{{timezone}}\`、\`{{locale}}\`、\`{{utc_offset}}\`、\`{{session_started_at}}\`、\`{{current_time_iso}}\`、\`{{enabled_tools}}\`。后台只在前台显式调用 \`delegate_task\` 后启动；\`delegate_task\` 是唯一前后台任务交互工具。

## 常用只读/管理组（一览）

| 组 | 端点举例 | 说明 |
|---|---|---|
| 会话 | \`GET /sessions\` \`GET /sessions/:id\` \`/sessions/:id/utterances\` \`GET /recordings/:uttId.wav\` \`/sessions/:id/export\` \`GET /sessions/:id/transcript?after=&limit=\` \`GET /sessions/:id/task-events?after=&limit=\` \`GET /sessions/:id/rotation\` \`GET /sessions/:id/rotations\` \`POST /sessions/:id/rotation/trigger\` | 会话台账/语音段/录音回放/导出/会话转写与任务过程回放（按行 id 翻页，next=最后一行 id）；会话切换与记忆延续：\`rotation\` 当前状态快照（阶段 / 代次 / 占用率估算 / 本代时长，\`:id\`=current 表示当前活跃会话）、\`rotations\` 切换记录（每次一行：第 N→N+1 段、方案、触发、记忆全文 / 最近原文 / 后台任务段、耗时、模型）、\`trigger\` 手动压缩并切换（未被接受仍 200，\`data.accepted=false\` + \`reason\`）；开关与阈值走 \`PUT /config/rotation\` |
| 任务 | \`GET /tasks\`（\`?before=&beforeId=&limit=\` 翻历史）\`GET /tasks/:id\` \`GET /delegations/:id/messages?after=\` \`POST /delegations/:id/stop\` | 委派任务台账（重启后从库回放）、中间消息与手动停止 |
| 记忆 | \`GET /memory\` \`GET /memory/search?q=\` \`GET /memory/l2/:id\` | 双层记忆总览/混合检索/工件全文 |
| 配置 | \`GET /config/registry\` \`GET|PUT /config/:namespace\` \`GET /config/:namespace/history\` \`GET /config/source\` \`GET /config/export\` | 配置中心（PUT body \`{"values":{…}}\`；密钥字段脱敏回传）。**优先级：配置文件 > 设置页 > 代码默认**，配置文件提供的键 PUT 一律 400；source 含根文件、$include 加载结果、priority=file-first；export 下载「真正改过且≠默认」的键（永远抹掉密钥，可直接当 ~/.cpm-harness/config.json 模板）；全部键见 docs/config-reference.md |
| 应用/更新 | \`GET /app/info\` \`GET /app/update\` \`POST /app/update/download\` \`GET /app/update/status\` \`POST /app/update/install\` \`GET /app/update/cleanup\` \`POST /app/update/cleanup/mode\` \`POST /app/update/cleanup/resolve\` | 版本/构建信息与数据目录（\`/app/info\` 的 \`releaseProfile\` = 发行口径标识，只读诊断用，拿到一个成品可据此核出它是哪一套发行版；\`shell\` = 桌面壳外观能力 \`{features, material, titlebarOverlay, nativeGlass}\`：material 为本机能上的原生材质 liquid-glass/vibrancy/mica/acrylic/none，titlebarOverlay 为能否切 overlay 标题栏，nativeGlass 为能否打开原生玻璃开关（macOS 26+，玻璃档页面的 \`-apple-visual-effect\` 由系统画 Liquid Glass）；非桌面为 null。此刻实际生效的材质、原生玻璃开关与配色明暗看页面里的 \`window.__CPM_SHELL_APPEARANCE__\`（material / nativeGlass / appearance）；查更新源 latest.json（渠道 = Go 风格 GOOS-GOARCH：darwin-arm64 / darwin-amd64 / linux-amd64 / windows-amd64，桌面包取 app-version.json 的 channel；10 分钟缓存，\`?force=1\` 强刷）、下载校验 sha256、安装（auto 换包重启，仅 macOS / open：macOS 打开 DMG，Linux / Windows 在文件管理器里显示安装包、回 \`action: reveal-installer\` + \`revealed\`；\`/app/info\` 的 \`autoInstallBlockedCode\` 为不能自动安装的机器码）；打开类桌面动作（open-external / open-system-settings / reveal）失败回 500 且 msg = 机器码 \`app.opener_unavailable\` / \`app.opener_failed\`，Linux 上 open-system-settings 回 409 \`app.platform_unsupported\`；安装包善后：装成功只能由新版本首次启动判定，「下载」里的安装包按偏好 mode 处理——ask 弹一次询问 / delete 自动删除 / keep 保留不再问（默认 ask）；\`GET /app/update/cleanup\` 回 \`{mode, pending}\`（pending 只在装成功 + mode=ask + 文件还在时非 null），\`POST /app/update/cleanup/mode {mode}\` 改偏好，\`POST /app/update/cleanup/resolve {action: delete|keep, remember?}\` 处理 pending（remember=true 同时固化偏好；没有待处理 409）。删除只限「下载」目录里记录的那一个文件。写操作（含 \`/app/update/cleanup\` 的两个 POST、\`/app/open-external\` \`/app/reveal\` \`/app/save-download\` \`/app/quit\`）仅桌面客户端模式可用，否则 409 |
| 语音模型配方 | \`GET /o5/recipe-sources\` \`POST /o5/recipes/pull\` \`POST /o5/recipes/apply\` \`POST /o5/native-recipe\` | 「拉取原生配方」：来源列表（o5-adapter.recipeSources：自定义 URL / 部署自报 / 自己注册的配置中心类来源）→ pull \`{sourceId,url?}\` 拉目录并逐字段预览（新旧值、分组 o5/prompts/router、配置文件锁定、拒绝原因）→ apply \`{sourceId,recipeId,url?,groups,fingerprint}\` 重拉比对指纹后按组写入（版本历史可回滚）；拉不到落 \`ok:false\` + \`failure{code,step,message,nextStep}\`。native-recipe 是旧的部署自报只读探测。目录格式见配方来源适配器的 Schema |
| 待办/定时 | \`GET|POST|PUT|DELETE /todos\` \`GET /cron\` … | 八中心管理面 |
| 观测 | \`GET /metrics\` \`GET /traces\` \`GET /wire/sessions|events\` \`GET /bus/registry|messages\` \`GET /topology\` \`GET /health/precheck\` | 监控/trace/wire 台账/总线/拓扑/体检 |
| MCP | \`GET|POST /mcp/servers\` \`PUT|PATCH|DELETE /mcp/servers/:name\` \`POST /mcp/servers/:name/refresh\` | MCP server 状态、增删改与重连（详见下节；浏览器操作 = 启用 \`browser\` server 后工具入后台工具面） |
| 语音转写 | \`GET /asr/status\` \`POST /asr/models/:id/download\` \`POST /asr/models/:id/verify\` \`DELETE /asr/models/:id\` | 转写方式（\`asr.provider\`=local 本机自启 / remote 外部服务）、本机模型体积 / 是否齐备 / 下载进度（会话中限速、失败原因）、识别线程状态、\`autoDownload\`（模型缺失时是否自动下载）、\`remote\`（外部转写最近一次失败 / 成功、回退本机的段数）；下载 body \`{"force":true}\` = 重新下载；模型 id：\`sensevoice-small\` / \`paraformer-zh-small\`。开关与模型选择走 \`PUT /config/asr\`，说明见 docs/asr.md |
| 声纹锁 | \`GET /speaker-lock/status\` \`POST /speaker-lock/model/download\` \`DELETE /speaker-lock/model\` | 工作模式、\`effective\`（是否真在过滤：mode≠off 且模型就绪、引擎没失败）、不生效原因、默认模型（3D-Speaker CAM++，192 维，约 27MB）的路径 / 是否自定义目录 / 盘上状态（missing / downloading / failed / sizeMismatch / installed）/ 下载进度；下载 body \`{"force":true}\` = 重新下载；自定义模型目录时下载 / 删除回 400。mode 从 off 切到 observe / enforce 时自动下载一次，开关走 \`PUT /config/speakerLock\` |
| 音色库 | \`GET /voices\` \`POST /voices/check\` \`POST /voices\` \`PATCH /voices/:id\` \`DELETE /voices/:id\` \`GET /voices/:id/audio\` | semantic-v4 的音色（会话开始时上传的参考音频）。列表随包音色在前（\`builtin:ref_minicpm_signature_fix.wav\` = 默认音色，不可改名 / 删除）；新增 body \`{"name","source":"import"|"record","audio":<原文件字节的 base64>,"filename"?}\`，任意常见格式（mp3 / m4a / wav / flac…），**服务端转换**（WAV 自己解，其它交 macOS afconvert，其次 ffmpeg）并剪掉首尾静音，统一存成 16 kHz 单声道 PCM16 WAV（\`<数据根>/voices/<sha256>.wav\`），1–60 秒、有声部分 ≥1 秒；\`/voices/check\` 同样转换校验但不存（回时长 / 有声时长 / 剪掉的静音）；同一段声音再传回已有那条（\`duplicate:true\`）；改名 body \`{"name"}\`；正在使用的（= \`o5-adapter.voice\`）删除回 409；\`:id\` 里的冒号要 URL 编码。选用走 \`PUT /config/o5-adapter\` 的 \`voice\`（空 = 跟随模型设置）。契约见 \`@cpmo/protocol\` voice.ts |
| 浏览器伴读 | \`GET /reading-companion/status\` \`POST /reading-companion/extension/export\` | 伴读扩展的连接状态（\`{enabled, listening, port, connected, recentlyAlive, browser?, extensionVersion?, listenError?, tokenConfigured, lastSeenAt?}\`；总开关 \`reading-companion.enabled\` 默认关，关着不监听端口）；导出 body \`{"reveal"?: true}\` 把扩展写到下载目录下的 \`cpmo-reading-companion/\`（端口 / 令牌写进 config.js，重新导出原地替换），回 \`{path, port}\`，reveal 只在桌面版替你打开目录。失败回机器码：插件未装载 503 \`reading_companion.not_wired\`、总开关关着 409 \`reading_companion.disabled\`、写盘失败 500 \`reading_companion.export_failed\`。设计见 docs/reading-companion.md，契约见 \`@cpmo/protocol\` reading-companion.ts |
| 系统音频设备 | \`GET /system/audio-devices\`（\`?refresh=1\` 跳过缓存） | 本机此刻的默认输入 / 输出设备名与连接方式（\`transport\`：builtin / bluetooth / usb / hdmi / displayport / airplay / virtual / aggregate / other）、全部设备列表、名字像耳机 / 像音箱（\`headphones\` / \`speaker\`：蓝牙 / USB 设备靠它判外放，两个都不像 = 认不出）；只在 macOS 上有数据（\`system_profiler SPAudioDataType -json\`，缓存 5 秒），其它平台 \`supported:false\`。前端「音频设备」面板显示当前设备并判定外放回声风险。打开「系统设置 › 声音」走 \`POST /app/open-system-settings {"pane":"sound"}\`（仅桌面客户端；同一接口的 \`"pane":"camera"\` 打开摄像头权限面板、\`"pane":"microphone"\` 打开麦克风权限面板——摄像头 / 麦克风被系统拒过一次后不再弹授权窗，界面的「打开摄像头权限设置」「打开麦克风权限设置」按钮走的就是它） |

## MCP 服务（增删改）

增删改都落配置中心 \`mcp.servers\`（热生效：连 / 断 + 工具注册 / 注销；在线 server 改了连接参数立即重连；config_history 留痕）。\`mcp.servers\` 由配置文件提供时写接口一律 400。状态接口不回显密钥：只给 \`authHeaderSet\`（配没配独立鉴权头）与 \`envKeys\`（环境变量键名）。

| 方法与路径 | 说明 |
|---|---|
| \`GET /mcp/servers\` | 各 server 状态、工具数与工具清单 |
| \`POST /mcp/servers\` | 新增 \`{"name","label"?,"url"|"command"+"args"?+"env"?,"enabled"?,"authHeader"?}\`：传输二选一（HTTP 填 url / stdio 填 command）；\`name\` 小写字母开头的 \`[a-z0-9-]\`、≤64 字符；\`enabled\` 缺省 true（加完即连）；重名 409 |
| \`PUT /mcp/servers/:name\` | 整条更新（不支持改名，body 的 name 省略或须与路径一致）：\`authHeader\` 省略 = 不变、\`""\` = 清除；\`env\` 省略 = 不变、对象 = 整体替换（值为 \`null\` = 沿用已存的值）；\`enabled\` 省略 = 沿用；未知 404 |
| \`PATCH /mcp/servers/:name\` | 只改 \`enabled\` / \`label\` / \`authHeader\`，其余字段（env / command / args / url）原样保留；别的键 400；未知 404 |
| \`DELETE /mcp/servers/:name\` | 删除（断开、注销其工具），回 \`{name, deleted:true}\`；未知 404 |
| \`POST /mcp/servers/:name/refresh\` | 重连 + 重发现（重置退避） |

\`\`\`sh
# 加一个 stdio 型 server（带环境变量），停用它（env 保留），再删掉
curl -s -X POST $BASE/api/v1/mcp/servers -H 'Content-Type: application/json' \\
  -d '{"name":"github","command":"npx","args":["-y","@modelcontextprotocol/server-github"],"env":{"GITHUB_TOKEN":"<token>"}}'
curl -s -X PATCH $BASE/api/v1/mcp/servers/github -H 'Content-Type: application/json' -d '{"enabled":false}'
curl -s -X DELETE $BASE/api/v1/mcp/servers/github
\`\`\`

## 后台新能力速览（经对外 API 也可用）

对外提交的任务（\`POST /brain/tasks\` 等）跑同一套后台 ReAct，以下能力在 request 里直接用自然语言就能触发：

- **画布**：「用画布展示…」→ \`show_canvas\`（结果出现在 CPM-o Desktop 界面画布区与历史台账；收藏模板可 \`tpl:<id>\` 复用填数据）
- **网页直读**：「读一下 https://… 的内容」→ \`read_web\`（正文提取，超长落工件）
- **桌面打开**：「写个 report.html 然后打开」→ \`file_write\` + \`open_path\`（用户电脑默认应用；无头环境自动不可用）
- **浏览器操作**：设置页启用 Playwright MCP（\`browser\` server）后 → \`mcp_browser_*\`（导航/点击/截图等，走授权门）

以上开关：任务模型工具与 MCP 服务在「能力」页（工具服务参数在能力页 › 设置），交互画布在「画布」页 › 设置。
`;

const extraSections: string[] = [];

/**
 * 追加一节自述文档。本发行自带的附加路由组（extra-routes.ts）在登记路由的同时登记自己那一节——
 * 没装这些路由的发行里，文档里也就没有那几节，不会出现「文档写了但请求 404」。
 */
export function registerExtraApiDocsSection(markdown: string): void {
  const section = markdown.trim();
  if (section !== '' && !extraSections.includes(section)) extraSections.push(section);
}

/** 当前这套路由的自述文档（基础正文 + 已登记的附加节；GET /docs.md 与 HTML 版都读它）。 */
export function adminApiDocsMarkdown(): string {
  if (extraSections.length === 0) return ADMIN_API_DOCS_MARKDOWN;
  // 「后台新能力速览」是收尾节，附加节插在它前面
  const anchor = '## 后台新能力速览';
  const at = ADMIN_API_DOCS_MARKDOWN.indexOf(anchor);
  const block = `${extraSections.join('\n\n')}\n\n`;
  return at === -1
    ? `${ADMIN_API_DOCS_MARKDOWN}\n${block}`
    : `${ADMIN_API_DOCS_MARKDOWN.slice(0, at)}${block}${ADMIN_API_DOCS_MARKDOWN.slice(at)}`;
}

/** 极简样式化 HTML（与 /brain/docs 同款零依赖渲染：转义后按行渲染标题/代码块/表格）。 */
export function renderAdminDocsHtml(): string {
  const escaped = adminApiDocsMarkdown().replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>管理面接口 · CPM-o Desktop</title>
<style>
:root{--ink:#29261b;--ink2:#6b675c;--line:#e8e6dc;--accent:#b45309;--bg:#faf9f5}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.7 -apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",sans-serif}
main{max-width:860px;margin:0 auto;padding:32px 20px 60px;white-space:pre-wrap;word-break:break-word}
</style></head><body><main>${escaped}</main>
<div style="text-align:center;color:var(--ink2);font-size:12px;padding-bottom:24px">CPM-o Desktop · 管理面接口 · Markdown 版 <a href="/api/v1/docs.md">/docs.md</a> · 对外委派 API <a href="/api/v1/brain/docs">/brain/docs</a></div>
</body></html>`;
}
