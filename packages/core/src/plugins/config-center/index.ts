/**
 * config-center 插件 —— 配置中心（architecture.md §10.5：SQLite 落盘 + JSON 值 + 版本历史 + 热生效）。
 *
 * 提供两个服务：
 * - ctx.configCenter：ConfigService（get/set/subscribe，configs + config_history 表）；
 * - ctx.configRegistry：ConfigRegistry（各插件经 ConfigurablePlugin 基类注册配置面，
 *   admin-server 据此枚举并驱动通用表单）。
 *
 * 热生效：ConfigService.subscribe 广播变更，ConfigurablePlugin 失效缓存即取新值，
 * 需要即时重建内部状态的插件覆写 onConfigChanged 钩子（如 metrics 哨兵定时器重建）；
 * 刻意不做 Cordis 插件级 reload——连接/会话类配置按"下次调用/下次会话生效"语义落地
 * （o5-adapter 端点方言、interaction.mode 等均是），避免热重载打断音频时钟。
 */
import { Context } from 'cordis';
import { ConfigService, ENV_CONFIG_FILE, DEFAULT_CONFIG_FILE } from '../../services/config';
import { ConfigRegistry } from '../../services/configurable';

declare module 'cordis' {
  interface Context {
    /** 根配置文件路径（createApp 传或 CPM_CONFIG_FILE；支持 $include）。 */
    configFile?: string;
  }
}

export const name = 'config-center';
// configFile 不是 Cordis 服务，是 createApp 注入的合成属性（生产路径先赋值再装载插件，无告警；
// 测试直接 ctx.plugin(config-center) 不赋值时有"[W] ... is not registered"噪音，属无害、可忽略）。
export const inject = ['sqlite'];

// Cordis: className 里使用可注入服务时把它声明进 inject 即不再告警。configFile 属于可选，
// 用受控默认值兜底（缺库路径/测试上下文没注册时不至于卡住装载）。
/** 根配置文件路径：优先 createApp 传入的 options（接 AppOptions.configFile），
 *  否则 CPM_CONFIG_FILE 环境变量，再否则默认 ~/.cpm-harness/config.json（与沙盒启动器同源）。 */
export function resolveConfigFile(explicit: string | undefined): string | undefined {
  return explicit ?? process.env[ENV_CONFIG_FILE] ?? DEFAULT_CONFIG_FILE;
}

export function apply(ctx: Context): void {
  // 必须用 ctx.set（而非 ctx.provide）：set 会广播 internal/service 事件，
  // 唤醒先于本插件注册、还在等待这两个服务的 ctx.inject 回调
  // （如 ExecutorService 构造器里延迟注册 'executor' 配置面）；
  // provide 只静默写入存储，不发事件，先挂起的依赖方永远不会被激活。
  // configFile 透传给 ConfigService：配置文件层优先于 DB（文件里写了的键在设置页只读），文件没写的键仍由 DB/GUI 管理。
  const file = resolveConfigFile(ctx.configFile);
  ctx.set('configCenter', new ConfigService(ctx.sqlite.db, file));
  ctx.set('configRegistry', new ConfigRegistry());
}
