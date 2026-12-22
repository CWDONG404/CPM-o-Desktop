<div align="center">

<img src="desktop/icon/icon-1024.png" width="112" alt="CPM-o Desktop" />

<h1>CPM-o Desktop</h1>

<a href="https://openbmb.cn/en/application/cpm-o-desktop">Official website</a>

<p><b>A desktop agent harness for MiniCPM-o 5.5, a full-duplex, omni-modal model.</b></p>

![Platform](https://img.shields.io/badge/platform-macOS%20%C2%B7%20Linux%20%C2%B7%20Windows-555?style=flat-square)
![License](https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square)
![TypeScript](https://img.shields.io/badge/lang-TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)
![Tauri](https://img.shields.io/badge/shell-Tauri%202-24C8D8?style=flat-square&logo=tauri&logoColor=white)
![SQLite](https://img.shields.io/badge/storage-SQLite-003B57?style=flat-square&logo=sqlite&logoColor=white)

[Introduction](#introduction) · [Capabilities](#capabilities) · [Demo & Metric](#demo--metric) · [Quick start](#quick-start) · [FAQ](#faq) · [Community](#community) · [Citation](#citation) · [License](#license)

English · [简体中文](README.zh-CN.md)

</div>

## Introduction

**CPM-o Desktop** is an open-source agent harness for MiniCPM-o 5.5. It includes a local runtime and a desktop client. Agents can process audio, video, text and events together. They keep listening and responding to interruptions and follow-up questions even as they carry out multi-step tasks, call tools or coordinate with sub-agents.

Developers can connect their own model endpoints, add tools through plugins and MCP, and use the built-in task manager, memory retrieval and permission controls. The desktop client shows conversations, task progress and tool calls so you can trace and debug a request from the first user input to the final reply.

### Architecture

An asynchronous message bus separates real-time conversation from task execution. While the background model reasons through a task or waits for a tool, the foreground keeps listening and speaking, so you can interrupt or give new instructions.

<img src="docs/figures/cpmo-harness-main.svg" width="100%" alt="MiniCPM-o 5.5 keeps listening and speaking while the task model runs tools and agents. An asynchronous bus carries requests, progress and results between them." />

- **Foreground.** MiniCPM-o 5.5 continuously processes audio, video, text and events. It listens while speaking, handles interruptions and calls lightweight tools directly.
- **Background.** A separate language model breaks complex tasks into steps, coordinates tools and delegates work to local [sub-agents](docs/sub-agents.md).
- **Message bus.** The foreground sends a request through `delegate_task` and keeps listening. Follow-ups and cancellations go to the active task. Progress, questions and a short spoken summary come back over the same bus.

See the [architecture guide](docs/architecture.md) for the audio pipeline, task routing and plugin interfaces.

## Capabilities

| Capability | What you can do |
| --- | --- |
| Full-duplex conversation | Share your camera or screen, talk over the assistant, or switch to text in the same session. Use [local speech recognition](docs/asr.md) for transcripts. |
| Task management | Add instructions to a running task, start an unrelated task in parallel, inspect tool calls or stop a task. Answer questions by voice or on screen. |
| Tools and plugins | Add a Cordis plugin, connect an MCP server or register a tool at runtime under `tools/dynamic/`. Review new tools before enabling them. |
| Local agents | Connect Codex, Claude Code and other CLI agents over ACP. Run in a registered workspace or isolate changes in a Git worktree. |
| Memory and retrieval | Keep a compact [memory profile](docs/foreground-memory.md) in the conversation. Search past notes and outputs with keyword and vector search in SQLite. |
| Permissions and diagnostics | Approve a tool once or for the session, or deny it. Trace a request from delegation to the spoken reply using bus events, tool logs and timing data. |

<details>
<summary><b>Desktop tour</b> · Conversation, tasks, tools, memory and more</summary>

<img src="docs/assets/readme/chat-overview-en.png" width="100%" alt="Conversation with a task list, approval request and question alongside the transcript" />

<table>
  <tr>
    <td width="50%" valign="top"><b>Tasks</b><br/>
      <img src="docs/assets/readme/tasks-en.png" width="100%" alt="Tasks page: background tasks grouped by session with step counts, elapsed time and failure reasons" />
    </td>
    <td width="50%" valign="top"><b>Tools and plugins</b><br/>
      <img src="docs/assets/readme/capabilities-en.png" width="100%" alt="Capabilities page: foreground tools, background tools, MCP servers and sub-agents with per-tool switches" />
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top"><b>Artifacts</b><br/>
      <img src="docs/assets/readme/outputs-en.png" width="100%" alt="Artifacts page: notes, files and command output archived by day" />
    </td>
    <td width="50%" valign="top"><b>Memory</b><br/>
      <img src="docs/assets/readme/memory-en.png" width="100%" alt="Memory page: compact L1 profile, L2 summary layer and compression state" />
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top"><b>Canvases</b><br/>
      <img src="docs/assets/readme/canvas-en.png" width="100%" alt="Canvas template library with sine wave, choice card, line, pie and bar chart templates" />
    </td>
    <td width="50%" valign="top"><b>Camera and screen sharing</b><br/>
      <img src="docs/assets/readme/chat-video-screen-share-en.png" width="100%" alt="Conversation page with a floating video window showing a shared screen fed to the model at 1 fps" />
    </td>
  </tr>
</table>

Screenshots use sample data and have been translated from Chinese. You can also enable the [browser reading companion](docs/reading-companion.md) or the [desktop companion](docs/desktop-pet.md).

</details>

<details>
<summary><b>Voice model support</b> · MiniCPM-o 5.5, GPT-Live and MOSS Live</summary>

The foreground adapter translates each provider's protocol into the same internal events. Switch voice models for the next session without changing the task model.

<img src="docs/assets/readme/duplex-models-en.png" width="100%" alt="Voice endpoints with MiniCPM-o selected" />

| Provider | Protocol | Tools and delegation | Video |
| --- | --- | --- | --- |
| MiniCPM-o | `semantic-v3`, `semantic-v4`, `semantic-v5` | Foreground tools and delegation | Yes |
| MiniCPM-o | `realtime-plain` | None | Yes |
| OpenAI GPT-Live | `gpt-live` | Delegation only | No |
| MOSS Live | `moss-live` | Foreground tools and delegation | Yes |

</details>

## Demo & Metric

### App in action

<table>
  <tr>
    <td width="50%" valign="top">
      <video src="docs/assets/readme/videos/demo-general-usage.mp4" controls muted loop playsinline preload="metadata" width="100%"></video>
      <p><b>Everyday use</b> — talking to MiniCPM-o 5.5 in the desktop app: listening, interrupting and delegating tasks hands-free.</p>
    </td>
    <td width="50%" valign="top">
      <video src="docs/assets/readme/videos/demo-coding-front-door-en.mp4" controls muted loop playsinline preload="metadata" width="100%"></video>
      <p><b>Coding by voice</b> — “Replace the mountains with a beach and add some palm trees.” MiniCPM-o 5.5 acknowledges the request and passes the edit to a local coding agent while you keep talking. The <a href="docs/coding-front-door.md">coding interface</a> shows the transcript, diff and terminal output.</p>
    </td>
  </tr>
</table>

### From desktop to hardware

The hardware versions below evolved from CPM-o Desktop to showcase the capabilities of MiniCPM-o 5.5.

<table>
  <tr>
    <td width="50%" valign="top">
      <video src="docs/assets/readme/videos/demo-o5-gesture-robot-vacuum.mp4" controls muted loop playsinline preload="metadata" width="100%"></video>
      <p><b>Gesture-controlled robot vacuum</b> — continuous gesture recognition in video mode; the robot vacuum follows the configured hand gestures.</p>
    </td>
    <td width="50%" valign="top">
      <video src="docs/assets/readme/videos/demo-o5-unitree-duplex.mp4" controls muted loop playsinline preload="metadata" width="100%"></video>
      <p><b>Unitree robot in full duplex</b> — talking with MiniCPM-o 5.5 in full duplex while the robot walks forward and backward.</p>
    </td>
  </tr>
</table>

### τ-Voice

**MiniCPM-o 5.5 + CPM-o Desktop scored 87.7% overall**, up **18.5 percentage points** from 69.2% for MiniCPM-o 5.5 alone. The largest gain was in airline tasks, from 62.0% to 86.0%.

<img src="docs/figures/tau-voice-comparison.svg" width="100%" alt="τ-Voice: MiniCPM-o 5.5 with CPM-o Desktop scored 87.7% overall, 86.0% on airline, 79.8% on retail and 97.4% on telecom." />

Both runs used the same MiniCPM-o 5.5 model. The highlighted configuration adds CPM-o Desktop and `gpt-6-astra` (medium) as the background model.

The top group shows our runs under the official τ-Voice v1 protocol, using the [evaluation bridge](docs/eval-bridge.md) where applicable. The bottom group lists vendor reports, official leaderboard scores and third-party evaluations separately because their setups may differ. The Setup column distinguishes bare models from systems with Harness; systems that delegate to a background model are marked With Harness. When multiple scores exist for the same model, only the highest is shown. [Scores and configurations for all 14 systems (CSV)](docs/figures/tau-voice-comparison.csv).

## Quick start

Download a desktop build from [Releases](https://github.com/OpenBMB/CPM-o-Desktop/releases) or run the web interface from source. See [platform support](docs/multiplatform.md) for macOS and Linux requirements and experimental Windows support.

### Run from source

Use Node.js 22.23.3 and pnpm 11.7.0 to match the release build. Run the initial build before starting the development server so it can load the core package from `dist/`.

```sh
git clone https://github.com/OpenBMB/CPM-o-Desktop.git
cd CPM-o-Desktop
pnpm install
pnpm -r build
pnpm dev
```

Open <http://localhost:46173>. The [coding interface](docs/coding-front-door.md) runs at <http://localhost:46180>. To build the native app, follow the [desktop build guide](desktop/README.md).

### Start a voice session

You can access the MiniCPM-o 5.5 Realtime API through the ModelBest Open Platform. [View MiniCPM-o 5.5 model details](https://platform.modelbest.cn/console/models/minicpm-o5-realtime).

In **Settings → Models & endpoints**, configure the two models using your own endpoints:

1. **Voice model:** Select MiniCPM-o, enter your deployment's WebSocket URL and choose the matching protocol. Use **Test connection**, then **Save & use**.
2. **Task model:** Enter an OpenAI-compatible API base URL, model name and API key. Choose **Save & use**.
3. Return to the start page, click the microphone and allow microphone access. Try interrupting a reply, then ask for a follow-up while a task runs.

SQLite is created on first launch. Data and settings live in `~/.cpm-harness` on macOS and Linux or `%USERPROFILE%\.cpm-harness` on Windows. Audio goes to your selected voice endpoint. See the [configuration reference](docs/config-reference.md) for file-based settings and optional services.

### FAQ

<details>
<summary><b>The connection test fails, or the first connection drops immediately.</b></summary>

<br/>

Check the endpoint URL and protocol first. If the gateway is reachable, the model worker may still be starting up or may be offline. Check the deployment and retry once the worker is ready. If the first connection closes with code `1011`, try reconnecting once.

</details>

<details>
<summary><b>I'm talking and nothing happens.</b></summary>

<br/>

Check the microphone permission first, in the browser and in the OS. Then look at `uplink_rms`
under Settings › Diagnostics › Monitoring: all zeros means audio is not reaching the pipeline. Also
make sure you are not muted.

</details>

<details>
<summary><b>I refreshed the page and the session was gone.</b></summary>

<br/>

That is expected: a duplex session lives and dies with its connection. Start a new one from the
start page — the history is still in the sidebar and can be replayed.

</details>

<details>
<summary><b>Does my audio leave the machine?</b></summary>

<br/>

Audio goes to the voice model endpoint you configure. If that endpoint is remote, your audio leaves the machine. Speech recognition, wake word detection, voiceprint checks and database storage are local by default. If you enable hosted transcription, audio also goes to that provider.

</details>

## Citation

If you use CPM-o Desktop in your research, please cite the software using this BibTeX entry.

```bibtex
@misc{cpmo_desktop,
  author = {{Modelbest Inc}},
  title  = {{CPM-o Desktop: An Open-Source Full-Duplex Omni Agent Harness for MiniCPM-o 5.5}},
  url    = {https://github.com/OpenBMB/CPM-o-Desktop}
}
```

## License

CPM-o Desktop is licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) and [THIRD-PARTY.md](THIRD-PARTY.md) for third-party licenses, asset sources and components distributed separately.

## 💬 Community

- For technical issues and feature requests, please open a [GitHub Issues](https://github.com/OpenBMB/CPM-o-Desktop/issues/new/choose). Include your platform, app version and steps to reproduce a bug.
- [Read the contribution guide](CONTRIBUTING.md) for development and test commands, and meet the [contributors](CONTRIBUTORS.md).
- Report security issues privately using [SECURITY.md](SECURITY.md).
- Join our community channels:

<table width="100%">
<tr>
<td width="50%" align="center"><b>Feishu Community</b></td>
<td width="50%" align="center"><b>Discord Community</b></td>
</tr>
<tr>
<td align="center"><img src="docs/assets/readme/qr/qr-feishu.png" width="200" alt="Feishu QR code"/></td>
<td align="center"><img src="docs/assets/readme/qr/qr-discord.png" width="200" alt="Discord QR code"/></td>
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
