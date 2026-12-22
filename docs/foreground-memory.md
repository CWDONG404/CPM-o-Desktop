# 前台记忆与会话切换

前台记忆为新连接提供有限的对话上下文。后台长期记忆另行维护，见[架构](architecture.md)。使用说明见[前后台记忆](./user-guide.md)。

| 组件 | 行为 |
| --- | --- |
| [原始存档](config-reference.md#foreground-archive) | 默认关闭。启用后将音视频和消息写入本机 `foreground-l0/`，不自动按容量清理。关闭只影响后续会话；删除会话会删除对应存档。 |
| [文本压缩](config-reference.md#foreground-memory) | 从 `session_transcript` 读取已提交文本，分批提取摘要和带来源的事件。原始媒体不会自动进入文本摘要。 |
| 检索 | `retrieve_memory` 按事件标题检索，返回相关事件原文。向量缺失时关键词检索仍可用。 |
| [会话切换](config-reference.md#rotation) | `rotation.enabled` 默认关闭。启用后根据端点用量或本地估算判断何时切换。`text` 使用模型压缩，`recent` 携带近期原文。 |

## 连接交接

两阶段预热需要支持独立事件的音频会话，并开启工具调用。旧连接继续处理输入，新连接先加载记忆；在对话停顿时同步增量并等待确认。诊断事件 `prefill_ready` 表示预热完成，`prefill_promoted` 才表示接管成功。

保持任务身份与模型调用 ID 分离。切换期间后台任务可以继续，但旧连接的调用 ID 不能作为新连接的工具结果回填。详见 [交接逻辑](../packages/core/src/plugins/interaction-bridge/handoff-delta.ts) 和 [会话切换插件](../packages/core/src/plugins/session-rotation/)。
