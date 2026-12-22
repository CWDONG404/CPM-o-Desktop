/**
 * 产品自有环境变量的读写（新名 `CPMO_*`，旧名 `CPM_HARNESS_*` 继续识别）。
 *
 * 新旧名映射表是 `@cpmo/protocol` 的 `PRODUCT_ENV_ALIASES`（唯一事实源，core 侧也从那里派生，
 * 见那个文件的说明：为什么必须有兼容层、为什么不设移除期限、哪些 `CPM_*` 不在范围内）。
 * 本文件只提供本包用的读写口径：读「新名 → 旧名 → undefined」，写「两个名字都写」。
 */

import { PRODUCT_ENV_ALIASES, type ProductEnvName } from '@cpmo/protocol';

export { PRODUCT_ENV_ALIASES, productEnvNames, type ProductEnvName } from '@cpmo/protocol';

function trimmed(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text !== undefined && text !== '' ? text : undefined;
}

/**
 * 读一个产品环境变量：新名优先，其次旧名，都没有（或只有空白）返回 undefined。
 * 空串与纯空白一律视为「没设」——与本包其它 env 读取口径一致。
 */
export function readProductEnv(env: NodeJS.ProcessEnv, name: ProductEnvName): string | undefined {
  return trimmed(env[name]) ?? trimmed(env[PRODUCT_ENV_ALIASES[name]]);
}

/**
 * 回写一个产品环境变量：新旧两个名字都写。
 * 下游进程（Tauri 壳、随包 npm 包装脚本、沙盒启动器）可能只认其中一个，少写一个就会退回默认值。
 */
export function writeProductEnv(env: NodeJS.ProcessEnv, name: ProductEnvName, value: string): void {
  env[name] = value;
  env[PRODUCT_ENV_ALIASES[name]] = value;
}
