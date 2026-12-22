<div align="center">

<img src="desktop/icon/icon-1024.png" width="112" alt="CPM-o Desktop" />

<h1>CPM-o Desktop</h1>

<a href="https://openbmb.cn/application/cpm-o-desktop">官方网站</a>

<p><b>CPM-o Desktop 是面向全双工全模态模型 MiniCPM-o 5.5 的桌面端 Agent Harness。</b></p>

![平台](https://img.shields.io/badge/%E5%B9%B3%E5%8F%B0-macOS%20%C2%B7%20Linux%20%C2%B7%20Windows-555?style=flat-square)
![许可证](https://img.shields.io/badge/%E8%AE%B8%E5%8F%AF%E8%AF%81-Apache--2.0-blue?style=flat-square)
![TypeScript](https://img.shields.io/badge/%E8%AF%AD%E8%A8%80-TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)
![Tauri](https://img.shields.io/badge/%E6%A1%8C%E9%9D%A2%E7%AB%AF-Tauri%202-24C8D8?style=flat-square&logo=tauri&logoColor=white)
![SQLite](https://img.shields.io/badge/%E5%AD%98%E5%82%A8-SQLite-003B57?style=flat-square&logo=sqlite&logoColor=white)

[项目简介](#项目简介) · [核心能力](#核心能力) · [演示与评测](#演示与评测) · [快速开始](#快速开始) · [常见问题](#常见问题) · [社区](#社区) · [引用](#引用) · [许可证](#许可证)

[English](README.md) · 简体中文

</div>

## 项目简介

**CPM-o Desktop** 是面向 MiniCPM-o 5.5 的开源 Agent 框架（Harness），包含本地运行时和桌面客户端。它支持 Agent 同时处理语音、视频、文字和事件。即使正在执行多步任务、调用工具或与子 Agent 协作，Agent 也能保持实时对话，随时响应用户的打断和追问。

开发者可以接入自己的模型服务，通过插件和 MCP 扩展工具，复用框架内置的任务管理、记忆检索和权限控制。桌面客户端支持查看对话、任务进度和工具调用，方便追踪和调试从用户请求到最终回复的完整过程。

### 架构

CPM-o Desktop 通过异步消息总线将实时对话与任务执行分开。后台进行多步推理或等待工具返回时，前台仍能听说、响应打断并接收新指令。

<img src="docs/figures/cpmo-harness-main-zh.svg" width="100%" alt="前台 MiniCPM-o 5.5 持续听说，后台任务模型调用工具和子 Agent。两者通过异步消息总线传递请求、进度和结果。" />

- **前台**：MiniCPM-o 5.5 持续处理音频、视频、文字和事件，边听边说，响应打断，并直接调用轻量工具。
- **后台**：独立的大语言模型将复杂任务拆成多个步骤，编排工具，调度本机的[子 Agent](docs/sub-agents.md) 协作。
- **消息总线**：前台通过 `delegate_task` 发出请求后继续听说。用户的补充要求和取消指令按任务分发，后台通过同一条总线发回进度、问题和可直接播报的摘要。

音频处理、任务路由与插件接口详见[架构设计](docs/architecture.md)。

## 核心能力

| 能力 | 使用方式 |
| --- | --- |
| 全双工对话 | 在同一会话里共享摄像头或屏幕，随时打断语音回复，也能切换到文字。可用[本机语音识别](docs/asr.md)生成转写。 |
| 任务管理 | 给进行中的任务追加要求，并行启动其他任务，查看工具调用或停止任务。后台需要确认细节时，可语音回答或在屏幕上点选。 |
| 工具与插件 | 通过 Cordis 插件扩展功能，接入 MCP 服务，或在 `tools/dynamic/` 下动态注册工具。新工具经审核后启用。 |
| 本机 Agent | 通过 ACP 接入 Codex、Claude Code 等命令行 Agent，在已登记的工作区中运行，也可用 Git worktree 隔离改动。 |
| 记忆与检索 | 前台只加载[精简记忆](docs/foreground-memory.md)，后台通过 SQLite 中的关键词和向量检索查找历史笔记与成果。 |
| 权限与诊断 | 工具调用可单次批准、会话内批准或拒绝。通过总线消息、工具日志和各阶段耗时，追踪从任务委派到语音回复的全过程。 |

<details>
<summary><b>界面一览</b> · 对话、任务、工具、记忆等</summary>

<img src="docs/assets/readme/chat-overview-zh.png" width="100%" alt="对话页：转写旁边显示后台任务、授权卡和提问卡" />

<table>
  <tr>
    <td width="50%" valign="top"><b>任务</b><br/>
      <img src="docs/assets/readme/tasks-zh.png" width="100%" alt="任务页：后台任务按会话归组，显示步骤数、耗时、停止按钮与失败原因" />
    </td>
    <td width="50%" valign="top"><b>工具与插件</b><br/>
      <img src="docs/assets/readme/capabilities-zh.png" width="100%" alt="能力页：前台工具、后台工具、MCP 服务与子智能体的开关" />
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top"><b>成果</b><br/>
      <img src="docs/assets/readme/outputs-zh.png" width="100%" alt="成果页：笔记、工件、命令输出按天归档" />
    </td>
    <td width="50%" valign="top"><b>记忆</b><br/>
      <img src="docs/assets/readme/memory-zh.png" width="100%" alt="记忆页：L1 精简信息、L2 汇总提炼层与压缩状态" />
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top"><b>画布</b><br/>
      <img src="docs/assets/readme/canvas-zh.png" width="100%" alt="画布模板库：正弦波演示、选择卡、折线图、饼状图、柱状图" />
    </td>
    <td width="50%" valign="top"><b>摄像头与屏幕共享</b><br/>
      <img src="docs/assets/readme/chat-video-screen-share-zh.png" width="100%" alt="对话页上叠着视频小窗，屏幕共享画面以 1 fps 送入模型" />
    </td>
  </tr>
</table>

截图使用演示数据。还可以按需启用[浏览器伴读](docs/reading-companion.md)或[桌宠](docs/desktop-pet.md)。

</details>

<details>
<summary><b>前台模型支持</b> · MiniCPM-o 5.5、GPT-Live 和 MOSS Live</summary>

适配层将各家的协议转换成统一的内部事件。前台模型切换后在下一次会话生效，后台模型无需重新配置。

<img src="docs/assets/readme/duplex-models-zh.png" width="100%" alt="语音模型端点列表，当前选用 MiniCPM-o" />

| 服务商 | 协议 | 工具与委派 | 视频 |
| --- | --- | --- | --- |
| MiniCPM-o | `semantic-v3`、`semantic-v4`、`semantic-v5` | 前台工具与任务委派 | 支持 |
| MiniCPM-o | `realtime-plain` | 不支持 | 支持 |
| OpenAI GPT-Live | `gpt-live` | 仅支持任务委派 | 不支持 |
| MOSS Live | `moss-live` | 前台工具与任务委派 | 支持 |

</details>

## 演示与评测

### 应用演示

<table>
  <tr>
    <td width="50%" valign="top">
      <video src="docs/assets/readme/videos/demo-general-usage.mp4" controls muted loop playsinline preload="metadata" width="100%"></video>
      <p><b>日常使用</b>：在桌面端与 MiniCPM-o 5.5 对话：边听边说、随时打断、语音分派任务。</p>
    </td>
    <td width="50%" valign="top">
      <video src="docs/assets/readme/videos/demo-coding-front-door-zh.mp4" controls muted loop playsinline preload="metadata" width="100%"></video>
      <p><b>用语音改代码</b>：「把背景里的山换成海滩，再加几棵椰子树。」MiniCPM-o 5.5 应声后，将修改要求交给本机的编程 Agent。它修改动画时，你可以继续对话，也可以在 <a href="docs/coding-front-door.md">Coding 前台</a>查看转写、代码差异和终端输出。</p>
    </td>
  </tr>
</table>

### 从桌面到硬件

以下硬件版本基于 CPM-o Desktop 演化而来，重点展示 MiniCPM-o 5.5 的能力。

<table>
  <tr>
    <td width="50%" valign="top">
      <video src="docs/assets/readme/videos/demo-o5-gesture-robot-vacuum.mp4" controls muted loop playsinline preload="metadata" width="100%"></video>
      <p><b>手势控制扫地机</b>：视频模式下连续手势识别，按设定手势自动控制扫地机。</p>
    </td>
    <td width="50%" valign="top">
      <video src="docs/assets/readme/videos/demo-o5-unitree-duplex.mp4" controls muted loop playsinline preload="metadata" width="100%"></video>
      <p><b>宇树机器人：前进与后退</b>：与 MiniCPM-o 5.5 全双工语音对话，控制机器人前进与后退。</p>
    </td>
  </tr>
</table>

### τ-Voice

**MiniCPM-o 5.5 + CPM-o Desktop 总分为 87.7%**，比 MiniCPM-o 5.5 单独运行时的 69.2% 高 **18.5 个百分点**。其中航空任务提升最大，从 62.0% 升至 86.0%。

<img src="docs/figures/tau-voice-comparison-zh.svg" width="100%" alt="τ-Voice：MiniCPM-o 5.5 + CPM-o Desktop 总分 87.7%，航空 86.0%，零售 79.8%，电信 97.4%。" />

两组实验使用相同的 MiniCPM-o 5.5 模型。图中高亮的方案加入了 CPM-o Desktop，后台模型为 `gpt-6-astra`（medium）。

图中上半部分是我们在 τ-Voice v1 官方协议下的实测结果，适用时通过[评测桥](docs/eval-bridge.md)接入。下半部分按来源列出厂商自报、官方榜单和第三方复测成绩，评测配置可能不同。“运行方式”列区分裸模型和使用 Harness 的方案，有后台模型的系统标为“使用 Harness”；同一模型存在多组成绩时仅保留最高分。[查看全部 14 组分数与配置（CSV）](docs/figures/tau-voice-comparison.csv)

## 快速开始

从 [Releases](https://github.com/OpenBMB/CPM-o-Desktop/releases) 下载桌面安装包，或从源码启动 Web 界面。macOS、Linux 的系统要求及 Windows 实验性支持情况见[平台说明](docs/multiplatform.md)。

### 从源码运行

建议使用与发布构建一致的 Node.js 22.23.3 和 pnpm 11.7.0。服务端从 `dist/` 加载核心包，首次启动开发服务器前需要先构建。

```sh
git clone https://github.com/OpenBMB/CPM-o-Desktop.git
cd CPM-o-Desktop
pnpm install
pnpm -r build
pnpm dev
```

打开 <http://localhost:46173>。[Coding 前台](docs/coding-front-door.md)的开发地址是 <http://localhost:46180>。如需构建原生应用，参见[桌面端打包指南](desktop/README.md)。

### 开始语音会话

通过面壁智能模型开放平台接入 MiniCPM-o 5.5 实时 API。[查看 MiniCPM-o 5.5 模型详情](https://platform.modelbest.cn/console/models/minicpm-o5-realtime)

在 **设置 → 模型与端点** 中配置自己的模型服务：

1. **前台语音模型**：选择 MiniCPM-o，填写部署服务的 WebSocket 地址，选择匹配的协议。点击「测试连接」，再点「保存并使用」。
2. **后台任务模型**：填写兼容 OpenAI 的 API 基础地址、模型名和 API Key，点击「保存并使用」。
3. 回到开始页，点击麦克风并允许访问。可以试着打断一次回复，再在后台任务执行时追加要求。

首次启动会自动创建 SQLite 数据库。数据和设置保存在 `~/.cpm-harness`，Windows 上为 `%USERPROFILE%\.cpm-harness`。音频会发送到你选择的语音端点。文件配置与可选服务见[配置参考](docs/config-reference.md)。

### 常见问题

<details>
<summary><b>连接测试失败，或者刚连上就断。</b></summary>

<br/>

先检查端点地址和协议。如果网关可达，后端模型服务可能仍在启动或已经下线。确认服务就绪后再试。如果首次连接以 `1011` 断开，可以先重连一次。

</details>

<details>
<summary><b>说话没反应。</b></summary>

<br/>

先查麦克风权限（浏览器和系统各一道）。再看「设置 › 诊断 › 监控」里的 `uplink_rms`，全零说明音频根本没进链路。
另外确认没处于静音。

</details>

<details>
<summary><b>刷新页面后会话没了。</b></summary>

<br/>

这是预期行为：双工会话与连接同生命周期，刷新即结束。回开始页重开一个即可，历史会话仍在左侧、可以回放。

</details>

<details>
<summary><b>我的声音会被传出去吗？</b></summary>

<br/>

音频会发送到你配置的语音模型端点。如果端点在远程服务器上，音频就会离开本机。语音转写、唤醒词检测、声纹核验和数据库存储默认都在本机完成。如果开启托管转写，音频也会发送给相应的服务商。

</details>

## 引用

如果你的研究使用了 CPM-o Desktop，可使用以下 BibTeX 条目引用本项目。

```bibtex
@misc{cpmo_desktop,
  author = {{Modelbest Inc}},
  title  = {{CPM-o Desktop: An Open-Source Full-Duplex Omni Agent Harness for MiniCPM-o 5.5}},
  url    = {https://github.com/OpenBMB/CPM-o-Desktop}
}
```

## 许可证

CPM-o Desktop 采用 [Apache License 2.0](LICENSE)。第三方许可、素材来源和需单独获取的组件见 [NOTICE](NOTICE) 和 [THIRD-PARTY.md](THIRD-PARTY.md)。

## 💬 联系我们

- 关于技术问题及功能请求，请提交 [GitHub Issues](https://github.com/OpenBMB/CPM-o-Desktop/issues/new/choose)。报告故障时，请附上平台、应用版本和复现步骤。
- [贡献指南](CONTRIBUTING.md)列出了开发流程和测试命令。感谢所有[贡献者](CONTRIBUTORS.md)。
- 安全问题请按 [SECURITY.md](SECURITY.md) 中的方式私下报告。
- 欢迎加入我们的社区与我们交流：

<table width="100%">
<tr>
<td width="50%" align="center"><b>飞书交流群</b></td>
<td width="50%" align="center"><b>Discord 社区</b></td>
</tr>
<tr>
<td align="center"><img src="docs/assets/readme/qr/qr-feishu.png" width="200" alt="飞书二维码"/></td>
<td align="center"><img src="docs/assets/readme/qr/qr-discord.png" width="200" alt="Discord 二维码"/></td>
</tr>
</table>

## Star History

<a href="https://star-history.com/#OpenBMB/CPM-o-Desktop&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=OpenBMB/CPM-o-Desktop&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=OpenBMB/CPM-o-Desktop&type=Date" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=OpenBMB/CPM-o-Desktop&type=Date" />
  </picture>
</a>
