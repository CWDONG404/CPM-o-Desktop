/**
 * brain 卸载（ctx.stop / 插件重载）：计时器、任务时钟、停止宽限全部清掉——卸载后到点不再碰已回收的总线 / 库，
 * 停止中的任务就地落定，不会永远停在 cancelling。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import { BUS_TOPIC_TASK_CANCELLING, type LlmClient } from '../src/plugins/brain';

/** 永不返回、也不理会取消信号的 LLM（ReAct 退不出来，只能靠宽限 / 卸载收口）。 */
const stuckLlm: LlmClient = { chat: () => new Promise(() => {}) };

const errors: unknown[] = [];
const onError = (error: unknown): void => {
  errors.push(error);
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** totalTimeoutMs 走配置中心（brain 配置面）；cancelGraceMs 是插件注入项。 */
async function createCtx(options: { cancelGraceMs?: number; totalTimeoutMs?: number } = {}): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  if (options.totalTimeoutMs !== undefined) ctx.configCenter.set('brain', 'totalTimeoutMs', options.totalTimeoutMs);
  ctx.plugin(brainPlugin, { llm: stuckLlm, ...(options.cancelGraceMs !== undefined ? { cancelGraceMs: options.cancelGraceMs } : {}) });
  await sleep(0);
  return ctx;
}

afterEach(() => {
  process.off('uncaughtException', onError);
  process.off('unhandledRejection', onError);
  errors.length = 0;
});

describe('brain 卸载钩子', () => {
  it('总超时时钟在卸载后不再触发停止路径：不抛未捕获的 TypeError，任务收口为「服务重启，任务中断」而不是永远 cancelling', async () => {
    process.on('uncaughtException', onError);
    process.on('unhandledRejection', onError);
    const ctx = await createCtx({ totalTimeoutMs: 200 });
    const center = ctx.brain;
    const task = center.delegate('会超时的任务');
    await sleep(30);
    expect(center.observe(task.id)?.status).toBe('running');
    await ctx.stop();
    // 卸载即收口（不等总超时到点）
    expect(center.observe(task.id)?.status).toBe('failed');
    expect(center.observe(task.id)?.cancelReason).toBe('restart');
    await sleep(400); // 越过原定的总超时
    expect(errors.map(String)).toEqual([]);
    expect(center.observe(task.id)?.status).toBe('failed');
  });

  it('停止宽限中卸载：不等宽限到点，按原停止原因立即落定（cancelled / user_stop）', async () => {
    process.on('uncaughtException', onError);
    process.on('unhandledRejection', onError);
    const ctx = await createCtx({ cancelGraceMs: 60_000 });
    const center = ctx.brain;
    const task = center.delegate('一直想不完的任务');
    await sleep(30);
    expect(center.cancel(task.id)).toBe(true);
    expect(center.observe(task.id)?.status).toBe('cancelling');
    const stopped = Date.now();
    await ctx.stop();
    await sleep(20);
    expect(center.observe(task.id)?.status).toBe('cancelled');
    expect(center.observe(task.id)?.cancelReason).toBe('user_stop');
    expect(Date.now() - stopped).toBeLessThan(5_000); // 远小于 60s 宽限
    expect(errors.map(String)).toEqual([]);
  });

  it('卸载后再停止（如会话收尾晚到）：发布走 publishSafely，不抛错、照常落定', async () => {
    process.on('uncaughtException', onError);
    process.on('unhandledRejection', onError);
    const ctx = await createCtx({ cancelGraceMs: 100 });
    const center = ctx.brain;
    const task = center.delegate('排队的任务');
    await sleep(30);
    await ctx.stop();
    // 已收口的任务再停是空操作；不抛错
    expect(() => center.cancel(task.id)).not.toThrow();
    await sleep(150);
    expect(errors.map(String)).toEqual([]);
  });

  it('总线拒收 cancelling 消息：停止照常落定（停止状态机的发布走 publishSafely，不把异常抛给调用方）', async () => {
    const ctx = await createCtx({ cancelGraceMs: 100 });
    const center = ctx.brain;
    const bus = ctx.bus as unknown as { publish: (message: { topic: string }) => unknown };
    const publish = bus.publish.bind(bus);
    bus.publish = (message) => {
      if (message.topic === BUS_TOPIC_TASK_CANCELLING) throw new Error('bus rejected');
      return publish(message);
    };
    expect(BUS_TOPIC_TASK_CANCELLING).toBe('brain.task.cancelling');
    const task = center.delegate('一直想不完的任务');
    await sleep(30);
    expect(() => center.cancel(task.id)).not.toThrow();
    await sleep(300); // 宽限 100ms 到点落定
    expect(center.observe(task.id)?.status).toBe('cancelled');
    await ctx.stop();
  });
});
