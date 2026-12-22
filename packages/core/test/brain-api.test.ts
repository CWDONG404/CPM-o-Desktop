/**
 * Brain-as-a-Service 单测：waitForTask 长轮询（事件/超时/终态即返）+
 * gateway delegate/observe/wait/apiAuthKey。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import { createBrainGateway, type LlmClient, type LlmMessage } from '../src/plugins/brain';

const contexts: Context[] = [];

/** 可控 LLM：defer=true 时挂起直到 release()。 */
function controllableLlm(): { llm: LlmClient; release: () => void } {
  let releaseFn: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    releaseFn = resolve;
  });
  return {
    llm: {
      chat: async () => {
        await gate;
        return { content: '任务结论：一切正常', toolCalls: [] };
      },
    },
    release: releaseFn,
  };
}

/** 测试替身：立即给结论的确定性 LLM。 */
const quickLlm: LlmClient = { chat: async () => ({ content: '任务结论：已完成', toolCalls: [] }) };

/** llm=null：不注入任何客户端（模拟真实环境里「未配置 API Key」）。 */
async function createTestContext(llm: LlmClient | null = quickLlm, cancelGraceMs?: number): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(brainPlugin, {
    ...(llm !== null ? { llm } : {}),
    ...(cancelGraceMs !== undefined ? { cancelGraceMs } : {}),
  });
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

describe('waitForTask', () => {
  it('终态任务立即返回；不存在返回 undefined', async () => {
    const ctx = await createTestContext();
    const task = ctx.brain.delegate('快速任务');
    await ctx.brain.waitForTask(task.id, 5_000);
    const settled = await ctx.brain.waitForTask(task.id, 0); // 已终态：timeout=0 也立即返回
    expect(settled?.status).toBe('done');
    expect(await ctx.brain.waitForTask('task_nope', 100)).toBeUndefined();
  });

  it('任务模型未配置 API Key：任务直接 failed 并说明原因，不产出任何替身回复', async () => {
    const ctx = await createTestContext(null);
    const task = ctx.brain.delegate('帮我查一下明天的天气');
    const settled = await ctx.brain.waitForTask(task.id, 5_000);
    expect(settled?.status).toBe('failed');
    expect(settled?.error).toContain('任务模型未配置');
    expect(settled?.result ?? '').toBe('');
  });

  it('运行中任务：完成事件即时唤醒（不等满超时）', async () => {
    const { llm, release } = controllableLlm();
    const ctx = await createTestContext(llm);
    const task = ctx.brain.delegate('慢任务');
    const started = Date.now();
    setTimeout(release, 150);
    const settled = await ctx.brain.waitForTask(task.id, 30_000);
    expect(settled?.status).toBe('done');
    expect(settled?.result).toContain('一切正常');
    expect(Date.now() - started).toBeLessThan(5_000); // 远小于 30s 超时
  });

  it('超时返回当前快照（仍在运行），不算错误', async () => {
    const { llm, release } = controllableLlm();
    const ctx = await createTestContext(llm);
    const task = ctx.brain.delegate('永远慢');
    const snapshot = await ctx.brain.waitForTask(task.id, 200);
    expect(snapshot?.status).toBe('running');
    release(); // 收尾防泄漏
    await ctx.brain.waitForTask(task.id, 5_000);
  });

  it('cancel 唤醒等待者，状态 cancelled（等待者只在终态醒来，不停在 cancelling）', async () => {
    // 永不 release 且不理会取消信号的 LLM：ReAct 退不出来，只能靠停止宽限到点落定
    const { llm } = controllableLlm();
    const ctx = await createTestContext(llm, 300);
    const task = ctx.brain.delegate('会被取消');
    setTimeout(() => ctx.brain.cancel(task.id), 100);
    const startedAt = Date.now();
    const settled = await ctx.brain.waitForTask(task.id, 30_000);
    expect(settled?.status).toBe('cancelled');
    expect(settled?.cancelReason).toBe('user_stop');
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(300); // 宽限内一直是 cancelling
  });
});

describe('createBrainGateway 对外委派面', () => {
  it('delegate/observe/wait 视图含 result 全文；apiAuthKey 配置中心优先', async () => {
    const ctx = await createTestContext();
    const gateway = createBrainGateway(ctx.brain);
    // API 关闭态
    expect(gateway.apiAuthKey()).toBeUndefined();
    // 配置中心设 key
    ctx.configCenter.set('brain', 'apiAuthKey', 'test-auth-key');
    expect(gateway.apiAuthKey()).toBe('test-auth-key');
    // delegate → wait → observe
    const submitted = gateway.delegate('外部委派任务');
    // 注入的 LLM 极快：提交后可能已进入 running / done
    expect(['pending', 'running', 'done']).toContain(submitted.status);
    const settled = await gateway.wait(submitted.id, 5_000);
    expect(settled?.status).toBe('done');
    expect(settled?.result).toBeTruthy(); // 对外视图带 result 全文
    expect(gateway.observe(submitted.id)?.result).toBe(settled?.result);
    expect(gateway.observe('task_nope')).toBeUndefined();
  });
});

describe('对外委派也带会话运行时上下文（当前时间等，审查 D12）', () => {
  /** 记下每次调用的消息（深拷贝），结论立即给出。 */
  function recordingLlm(): { llm: LlmClient; chats: LlmMessage[][] } {
    const chats: LlmMessage[][] = [];
    return {
      chats,
      llm: {
        chat: async (messages) => {
          chats.push(messages.map((message) => ({ ...message })));
          return { content: '今天是十月二日。', toolCalls: [] };
        },
      },
    };
  }

  /** 末条 user 正文里的 [会话运行时上下文] 块（键 → 值）。 */
  function runtimeBlock(messages: LlmMessage[]): { body: string; fields: Map<string, string> } {
    const body = messages.at(-1)?.role === 'user' ? messages.at(-1)!.content : '';
    const at = body.indexOf('[会话运行时上下文]');
    const fields = new Map<string, string>();
    if (at >= 0) {
      for (const line of body.slice(at).split('\n').slice(1)) {
        const eq = line.indexOf('=');
        if (eq > 0) fields.set(line.slice(0, eq), line.slice(eq + 1));
      }
    }
    return { body, fields };
  }

  it('单发任务（/brain/tasks、chat/completions 同一入口）：正文尾部带当前时间与时区，不出空 session_id，system 段不含', async () => {
    const { llm, chats } = recordingLlm();
    const ctx = await createTestContext(llm);
    const gateway = createBrainGateway(ctx.brain);
    const before = Date.now();
    const submitted = gateway.delegate('今天几号');
    expect((await gateway.wait(submitted.id, 5_000))?.status).toBe('done');
    const messages = chats[0] ?? [];
    const { body, fields } = runtimeBlock(messages);
    expect(body.startsWith('今天几号')).toBe(true); // 请求在前、运行时上下文在尾部
    expect(body).toContain('\n\n[会话运行时上下文]');
    const now = Date.parse(fields.get('current_time_iso') ?? '');
    expect(now).toBeGreaterThanOrEqual(before - 1_000);
    expect(now).toBeLessThanOrEqual(Date.now() + 1_000);
    expect(fields.get('timezone')).toBeTruthy();
    expect(fields.get('utc_offset')).toMatch(/^[+-]\d{2}:\d{2}$/);
    expect(fields.has('session_id')).toBe(false); // 单发任务没有会话
    const system = messages.filter((message) => message.role === 'system').map((message) => message.content).join('\n');
    expect(system).not.toContain('current_time_iso'); // 缓存前缀：时间绝不进 system
  });

  it('会话版每一轮：session_id=会话号、session_started_at=会话创建时间、current_time_iso=本轮提交时刻', async () => {
    const { llm, chats } = recordingLlm();
    const ctx = await createTestContext(llm);
    const gateway = createBrainGateway(ctx.brain);
    const session = gateway.createSession('日程');
    const outcome = gateway.postSessionMessage(session.id, '明天周几');
    expect(outcome.accepted).toBe(true);
    if (!outcome.accepted) return;
    expect((await gateway.wait(outcome.task.id, 5_000))?.status).toBe('done');
    const { body, fields } = runtimeBlock(chats[0] ?? []);
    expect(body.startsWith('明天周几')).toBe(true);
    expect(fields.get('session_id')).toBe(session.id);
    expect(fields.get('session_started_at')).toBe(new Date(session.createdAt).toISOString());
    expect(Date.parse(fields.get('current_time_iso') ?? '')).toBeGreaterThanOrEqual(session.createdAt);
  });
});
