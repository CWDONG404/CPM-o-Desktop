/**
 * 会话推送目标的装载接缝（契约见 @cpmo/protocol session-push.ts）。
 *
 * 「把一场会话推到外部对话库 / 语料库」是一个**可插拔目标**：实现方是某个插件，
 * 它在 apply() 里 `ctx.provide('sessionPush', gateway)` 把自己接上；管理面经
 * {@link resolveSessionPushGateway} 现取，取不到就不接这条路由（界面随之隐藏入口）。
 *
 * 本发行可以一个推送目标都不带 —— 那时 `ctx.sessionPush` 恒为 undefined，
 * 这是**正常形态**，不是「功能坏了」：公共代码不内置任何目标，也不对 targetId 做分支。
 * 想加一个目标，写一个插件 provide 上来即可，不需要改这里。
 */
import type { Context } from 'cordis';
import type { SessionPushGateway } from '@cpmo/protocol';

declare module 'cordis' {
  interface Context {
    /** 当前发行装载的会话推送目标；没装任何目标时缺席。 */
    sessionPush?: SessionPushGateway;
  }
}

/**
 * 取当前装载的推送目标网关；没有则 undefined（调用方据此隐藏入口 / 回「未接线」，
 * **不要**在这里造一个点了必失败的占位网关）。
 */
export function resolveSessionPushGateway(ctx: Context): SessionPushGateway | undefined {
  return (ctx as { sessionPush?: SessionPushGateway }).sessionPush;
}
