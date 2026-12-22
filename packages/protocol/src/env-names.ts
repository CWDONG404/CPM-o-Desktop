/**
 * 产品自有环境变量的「新名 → 旧名」映射（唯一事实源）。
 *
 * 产品更名（CPM Harness → CPM-o Desktop）只换**名字**，不换**取值口径**：家目录仍是
 * `~/.cpm-harness`、库仍是 `harness.db`、配置仍是 `~/.cpm-harness/config.json`（已拍板不迁移用户数据）。
 *
 * 为什么必须有兼容层：旧名由仓外多方在设——若干演示仓、评测平台、数据工厂的脚本，
 * 以及**已经发布出去的**受管沙盒组件 hooks（`component.hooks.json` 写死
 * `CPM_HARNESS_HOME=/root/.cpm-harness`，不会随本仓库改名而更新）。一次性切名不会报错，
 * 只会静默回落默认值（落错家目录 / 跑错模式），极难排查。因此读取顺序恒为
 * **新名 → 旧名 → 调用方默认值**，兼容层不设移除期限。
 *
 * 放在 protocol 的理由：admin-server 与 core 两个包都要用，而 core 不能反向依赖 admin-server。
 * 这里只放**纯数据表**（不带 `NodeJS.ProcessEnv` 之类的进程类型），读写助手留在各自的消费包里：
 * admin-server 的 `src/env-names.ts` 提供 `readProductEnv` / `writeProductEnv`；
 * core 按自己既有的「常量就近放在消费点」风格，从本表取值派生各自的 `ENV_*` 常量。
 *
 * 范围：只收「产品名前缀」这一族。`CPM_` 的其余成员（`CPM_DATA_DIR` / `CPM_CONFIG_FILE` /
 * `CPM_DESKTOP_*` / `CPM_ASR_*` …）里的 `CPM` 指模型家族不是产品名，不在此表、不改名。
 */

/** 新名 → 旧名。新增产品自有环境变量时在这里登记，调用方只写新名。 */
export const PRODUCT_ENV_ALIASES = {
  /** 桌面家目录（库 / 日志 / 配置的共同父目录；默认 `~/.cpm-harness`）。 */
  CPMO_HOME: 'CPM_HARNESS_HOME',
  /** 进程形态分流：`eval-bridge` / `kernel-serve` / `hybrid`，缺省独立管理面。 */
  CPMO_MODE: 'CPM_HARNESS_MODE',
  /** 子智能体回连本进程 MCP 前门的 bearer（名字本身会被写进 codex / grok 配置）。 */
  CPMO_MCP_TOKEN: 'CPM_HARNESS_MCP_TOKEN',
  /** 自述版本号（评测桥 harness-info 用；缺省从制品 MANIFEST 推）。 */
  CPMO_VERSION: 'CPM_HARNESS_VERSION',
  /** 标记「正在解析登录 shell 环境」，供用户 rc 脚本自行短路（只进子进程）。 */
  CPMO_RESOLVING_ENVIRONMENT: 'CPM_HARNESS_RESOLVING_ENVIRONMENT',
  /** 沙盒启动器的配置覆盖文件路径（`~/.cpm-harness/overrides.json`）。 */
  CPMO_OVERRIDES: 'CPM_HARNESS_OVERRIDES',
  /** 沙盒启动器等待服务就绪的秒数上限。 */
  CPMO_WAIT_S: 'CPM_HARNESS_WAIT_S',
} as const;

/** 产品自有环境变量的新名。 */
export type ProductEnvName = keyof typeof PRODUCT_ENV_ALIASES;

/** 某个产品环境变量的「新名 + 旧名」二元组（按读取优先级排列）。 */
export function productEnvNames(name: ProductEnvName): readonly [ProductEnvName, string] {
  return [name, PRODUCT_ENV_ALIASES[name]];
}
