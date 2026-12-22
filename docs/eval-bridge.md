# 评测桥（eval-bridge）

[评测桥插件](../packages/core/src/plugins/eval-bridge/) 将外部评测程序接到应用的实时音频链路。它复用语音适配器和任务模型，不启动管理界面、感知和桌宠。评测程序需自行提供。

## 启动

先完成[源码构建](../README.zh-CN.md#快速开始)，在本地配置模型端点和凭证。评测服务提供连接 URL 和会话 ID。将它们放在当前进程的环境变量中：

```sh
node packages/core/dist/eval-bridge-cli.js \
  --url "$CPM_EVAL_BRIDGE_URL" --session "$CPM_EVAL_SESSION_ID" \
  --protocol eval_bridge_v1 --profile full
```

参数优先级：命令行、环境变量、配置文件、设置页、默认值。评测端会收到音频、转写、工具调用及耗时，使用合成样例，避免在日志和报告中包含连接令牌。

## 协议边界

- `eval_bridge_v1`：发出 `hello` 后等待 `ready`。输入是音频帧，输出包括音频、转写、回合边界和时延。工具由本机执行，评测端不替换前台工具定义。
- `o5_semantic_v3`、`gpt_live`：通过隧道接入已有客户端。协议帧和可观测指标因接入方式而异。
- [evalServe](config-reference.md#evalserve) 是管理服务的本机监听模式，默认关闭，需配置令牌。与上面的反向连接模式分开使用。

## 验证

```sh
pnpm --filter @cpmo/core exec vitest run test/eval-bridge.test.ts test/eval-faces-tunnel.test.ts
```

记录源码版本、评测集版本、协议、档位、前后台模型、工具权限、样本数量与评分方式，才能比较不同运行的成绩。另见[配置字段](config-reference.md#evalbridge)。
