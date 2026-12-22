/**
 * fork 单测（F1 一拆多）：双订阅分发、轨道过滤、背压队列满丢最旧、
 * 慢/异常消费者只丢自己的帧不拖累他人（红线 §14.1 的分发面保障）。
 */
import { describe, expect, it } from 'vitest';
import { ForkHub, type ForkFrame } from '../src/plugins/fork';

const frame = (track: ForkFrame['track'], payload: unknown = null): ForkFrame => ({
  track,
  payload,
  ts: Date.now(),
});

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('ForkHub', () => {
  it('双订阅者各收到一份复制（copy#1 小脑 / copy#2 大脑）', async () => {
    const hub = new ForkHub();
    const o5: ForkFrame[] = [];
    const brain: ForkFrame[] = [];
    hub.subscribe('o5', (f) => void o5.push(f));
    hub.subscribe('brain', (f) => void brain.push(f));
    hub.publish(frame('audio', 'a1'));
    hub.publish(frame('video', 'v1'));
    await tick();
    expect(o5.map((f) => f.payload)).toEqual(['a1', 'v1']);
    expect(brain.map((f) => f.payload)).toEqual(['a1', 'v1']);
  });

  it('轨道过滤：只订 audio/video 的订阅者收不到 event 轨', async () => {
    const hub = new ForkHub();
    const seen: string[] = [];
    hub.subscribe('o5', (f) => void seen.push(f.track), { tracks: ['audio', 'video'] });
    hub.publish(frame('audio'));
    hub.publish(frame('event'));
    hub.publish(frame('video'));
    await tick();
    expect(seen).toEqual(['audio', 'video']);
  });

  it('背压：慢消费者队列满丢最旧，快消费者不受影响', async () => {
    const drops: Array<[string, number]> = [];
    const hub = new ForkHub((name, dropped) => drops.push([name, dropped]));
    const fast: unknown[] = [];
    const slow: unknown[] = [];
    let releaseSlow: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    hub.subscribe('fast', (f) => void fast.push(f.payload));
    hub.subscribe(
      'slow',
      async (f) => {
        await gate; // 第一帧就卡住，后续帧全部积压在队列
        slow.push(f.payload);
      },
      { queueCapacity: 2 },
    );
    // 1 帧在消费中 + 容量 2 —— 第 4、5 帧应挤掉队列里最旧的 2、3 号帧？
    // 语义核对：publish 时队列长度 >= capacity 才丢最旧。
    for (let i = 1; i <= 5; i++) hub.publish(frame('audio', i));
    await tick();
    releaseSlow?.();
    await tick();
    await tick();
    expect(fast).toEqual([1, 2, 3, 4, 5]); // 快消费者一帧不丢
    expect(slow[0]).toBe(1); // 在消费中的第一帧完成
    // 慢消费者总量 = 1（消费中）+ 2（容量）；丢弃 2 帧且有丢帧回调
    expect(slow.length).toBe(3);
    expect(drops.filter(([name]) => name === 'slow').length).toBe(2);
    expect(drops.some(([name]) => name === 'fast')).toBe(false);
  });

  it('订阅者异常只吞掉自身，不影响其他订阅者后续分发', async () => {
    const hub = new ForkHub();
    const ok: unknown[] = [];
    hub.subscribe('bad', () => {
      throw new Error('boom');
    });
    hub.subscribe('good', (f) => void ok.push(f.payload));
    hub.publish(frame('audio', 1));
    hub.publish(frame('audio', 2));
    await tick();
    expect(ok).toEqual([1, 2]);
  });

  it('退订后不再接收；同名重复订阅抛错', async () => {
    const hub = new ForkHub();
    const seen: unknown[] = [];
    const unsubscribe = hub.subscribe('once', (f) => void seen.push(f.payload));
    expect(() => hub.subscribe('once', () => {})).toThrow(/already exists/);
    hub.publish(frame('audio', 1));
    await tick();
    unsubscribe();
    hub.publish(frame('audio', 2));
    await tick();
    expect(seen).toEqual([1]);
  });
});
