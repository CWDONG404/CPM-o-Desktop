# 配置文件预设（CPM_CONFIG_FILE）

配置文件层的取值优先级是 **配置文件 > 设置页（DB）> 代码默认值**（详见 [config-reference.md](../config-reference.md) 开头）：
文件里写了的键优先生效、在设置页锁定为只读（改文件后重启）；文件里**只写与默认值不同的键**即可，没写的键照旧由设置页管理、缺省回落代码默认。用法：

```sh
# 指定预设文件启动（或把内容拷进默认路径 ~/.cpm-harness/config.json）
CPM_CONFIG_FILE=docs/config-presets/headless-sandbox.json node packages/core/dist/index.js
```

配置较大时，`CPM_CONFIG_FILE` 指向根文件，再用 `$include` 按前台、后台、工具注册拆分；include 相对路径以声明它的文件为基准：

```json
{
  "$include": ["./config/foreground.json", "./config/background.json", "./config/tools.json"]
}
```

数组后项覆盖前项，根文件覆盖全部 include；缺失、损坏或循环引用只跳过对应文件，可从 `GET /api/v1/config/source` 查看诊断
（设置页每个「配置文件」标签的 tooltip 也会指出该项来自哪一个具体文件）。

从现成环境生成预设：`GET /api/v1/config/export`（脱敏，只含真正改过且与默认值不同的项）或
`node scripts/export-config.mjs --db <库> --out <file>`（可加 `--exclude` / `--set` 微调），得到的文件可直接当 `CPM_CONFIG_FILE` 用。

## 预设清单

| 文件 | 场景 | 说明 |
|---|---|---|
| （无需文件） | **桌面本机**（默认形态） | 全部新能力默认即用：画布（canvas.*）、桌面打开（open_path）、网页直读（read_web/search url）都默认开；浏览器操作在设置页「任务模型 › MCP 服务」启用 `browser`（Playwright MCP）即可 |
| [headless-sandbox.json](./headless-sandbox.json) | **无头 / 沙盒部署** | 关掉依赖桌面的能力；画布/网页直读照常（画布在浏览器管理界面渲染，不依赖部署机桌面） |

## headless-sandbox 差异键说明

- `brain-tools.openPathEnabled: false` —— 无头机没有桌面，`open_path` 本就会自报 unavailable，
  显式关掉让它从工具列表整体剔除（模型看不到，省 token 也少一次无效尝试）。
- **浏览器 MCP（`mcp.servers` 里的 `browser`）保持默认关**，无头部署不要开（会在部署机上起 Chrome）。
  注意 `mcp.servers` 是**数组键**：文件里写了它就整组由文件提供（工具页的 server 启停 / 鉴权覆盖随之锁定）——
  想在设置页启停 server，就别在文件里写 `mcp.servers`。
- 其余键（模型端点/密钥、录音、感知等）按部署自行叠加，全部键与默认值见
  [config-reference.md](../config-reference.md) 与 [config.example.json](../config.example.json)。

> 密钥取值链：配置文件 > 设置页（DB）> 环境变量，每级空串视为未提供——文件里留空 `""` 的密钥不生效（沿用设置页 / 环境变量），
> 所以脱敏导出的模板可以直接落盘；要把密钥写进文件就填明文，注意文件权限（建议 chmod 600）。
