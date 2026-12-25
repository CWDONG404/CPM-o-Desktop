# 语音转写（ASR）

语音模型直接接收音频。ASR 另行生成会话记录、标题和后台任务所需的文本。转写故障时，先区分模型是否听到声音、界面是否收到转写。

| 模式 | 数据流 | 配置 |
| --- | --- | --- |
| 本机（默认） | 流式识别产生临时文本，录音分段结束后离线模型定稿 | `asr.provider=local`；首次使用可能下载模型 |
| 外部 | 音频另发往配置的转写服务 | `asr.provider=remote`；本机模型就绪时可用 `remoteFallbackLocal` 回退 |

本机模式只决定转写位置。连接远程语音模型时，通话音频仍会发送到该端点。详见[数据与隐私](./user-guide.md)。

**语种支持**：本机模型只认中 / 英 / 粤 / 日 / 韩（Paraformer 只认中英；`asr.localLanguage` 控制选哪种）。葡萄牙语、法语、俄语等语言本机识别不了，语音会被硬按中文解出汉字。要说这些语言，把转写切到外部服务：`asr.provider=remote` + `remoteProvider=openai-compatible`（或 `custom-http`），`language` 填对应语言码（如 `pt`）。注意 `remoteFallbackLocal` 默认开：外部服务失败的那段会回退本机模型，回退段的转写仍按 `localLanguage`（默认中文）解。

- 识别状态和下载进度：`GET /api/v1/asr/status`。短中文误判语种时，检查 `asr.localLanguage`。
- 离线环境：用 `CPM_ASR_MODELS_DIR` 指定已准备好的模型目录，用 `CPM_ASR_AUTO_DOWNLOAD=0` 禁止自动下载。
- 实现：[录音分段](../packages/core/src/plugins/recording/vad.ts) → [转写插件](../packages/core/src/plugins/asr/) → `utterances.text`。输入链路测试使用合成音频，见 [uplink-audio-chain.test.ts](../packages/core/test/uplink-audio-chain.test.ts)。

[配置字段](config-reference.md#asr) · [排障](./user-guide.md)
