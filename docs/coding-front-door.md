# Coding 前台

[使用指南](./user-guide.md) · [本机 Agent](sub-agents.md) · [配置](config-reference.md#coding-agent)

`apps/coding-web` 是独立的 Vite 应用。开发地址是 <http://localhost:46180>，打包后由本机服务挂载到 `/coding-front/`。主界面和 Coding 前台共用任务、权限与会话服务。

1. 语音会话带 `surface: "coding"`。前台通过 `delegate_task` 传递需求；启用 `coding-agent.delegateAgentParam` 后可额外指定 `agent`。
2. [Coding 插件](../packages/core/src/plugins/coding-agent/) 解析工作区和 Agent 档位，调用本机命令行程序。未选定工作区且无法唯一确定时，可使用临时目录。Git worktree 可隔离代码改动，命令仍有本机用户权限。
3. 应用保存任务状态、过程和差异。切换 Agent 时分别维护各自的会话标识。恢复通话时，`continueCallHistory` 可把之前的对话与工具结果加入语音模型上下文。

共享画面供语音模型使用；需要把图片交给支持图片的编程 Agent 时，前台另行调用 `take_photo`。提交问题时请使用演示工程和合成对话。

接口见 [coding-routes 测试](../packages/admin-server/test/coding-routes.test.ts)，任务流见 [coding-agent 测试](../packages/core/test/coding-agent.test.ts)。
