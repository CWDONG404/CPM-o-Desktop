/**
 * one-in-flight ACK 队列单测（丢最旧、input_id 匹配、unit_index 回退、plain 旁路）。
 */
import type { InputAppendEvent } from '@cpmo/protocol';
import { describe, expect, it } from 'vitest';
import { AckQueue } from '../src/plugins/o5-adapter/ack-queue';

function unit(seq: number): InputAppendEvent {
  const id = `unit_${String(seq).padStart(3, '0')}`;
  return { type: 'input.append', input_id: id, input: { audio: '', input_id: id } };
}

describe('AckQueue', () => {
  it('sends the first unit immediately and queues the rest', () => {
    const queue = new AckQueue();
    expect(queue.enqueue(unit(1)).send?.input_id).toBe('unit_001');
    expect(queue.enqueue(unit(2)).send).toBeNull();
    expect(queue.enqueue(unit(3)).send).toBeNull();
  });

  it('drops the oldest queued unit when the warmed queue exceeds 2', () => {
    const queue = new AckQueue();
    queue.enqueue(unit(1)); // in flight
    // 先完成一轮 ACK：冷启动窗口结束（空队列，豁免额度 0），回到容量 2
    queue.acknowledge({ type: 'response.unit.committed', input_id: 'unit_001' });
    queue.enqueue(unit(2)); // in flight
    queue.enqueue(unit(3));
    queue.enqueue(unit(4));
    const result = queue.enqueue(unit(5));
    expect(result.send).toBeNull();
    expect(result.dropped?.input_id).toBe('unit_003'); // 丢最旧
    // ACK 后放出的应是 unit_004（003 已被挤掉）
    const ack = queue.acknowledge({ type: 'response.unit.committed', input_id: 'unit_002' });
    expect(ack.send?.input_id).toBe('unit_004');
  });

  it('maxQueued 收紧上限（网关排队中）：一次挤掉多个最旧的，droppedUnits 全列出；放开后回到冷启动缓冲', () => {
    const queue = new AckQueue();
    queue.enqueue(unit(1)); // in flight（排队中卡在 outbox，ACK 不会来）
    for (let seq = 2; seq <= 9; seq += 1) queue.enqueue(unit(seq)); // 冷启动：8 个都缓冲
    const held = queue.enqueue(unit(10), { maxQueued: 3 });
    expect(held.droppedUnits.map((item) => item.input_id)).toEqual(['unit_002', 'unit_003', 'unit_004', 'unit_005', 'unit_006', 'unit_007']);
    expect(held.dropped?.input_id).toBe('unit_002');
    expect(queue.enqueue(unit(11), { maxQueued: 3 }).droppedUnits.map((item) => item.input_id)).toEqual(['unit_008']);
    // 排队结束（不再传 maxQueued）：回到冷启动上限，不再丢
    expect(queue.enqueue(unit(12)).droppedUnits).toEqual([]);
    const drained: string[] = [];
    let ack = queue.acknowledge({ type: 'response.unit.committed', input_id: 'unit_001' });
    while (ack.send !== null) {
      drained.push(ack.send.input_id);
      ack = queue.acknowledge({ type: 'response.unit.committed', input_id: ack.send.input_id });
    }
    expect(drained).toEqual(['unit_009', 'unit_010', 'unit_011', 'unit_012']);
  });

  it('buffers without dropping during backend cold start (before first ACK)', () => {
    const queue = new AckQueue();
    queue.enqueue(unit(1)); // in flight，ACK 迟迟不来（冷启动）
    for (let seq = 2; seq <= 17; seq += 1) {
      const result = queue.enqueue(unit(seq));
      expect(result.send).toBeNull();
      expect(result.dropped).toBeNull(); // 开场白不能丢
    }
    // 首 ACK 到来后按序排空，一个不少
    let ack = queue.acknowledge({ type: 'response.unit.committed', input_id: 'unit_001' });
    expect(ack.send?.input_id).toBe('unit_002');
    for (let seq = 2; seq <= 16; seq += 1) {
      ack = queue.acknowledge({ type: 'response.unit.committed', input_id: ack.send!.input_id });
      expect(ack.send?.input_id).toBe(`unit_${String(seq + 1).padStart(3, '0')}`);
    }
  });

  it('grandfathers the cold-start backlog after warm-up but caps new growth', () => {
    const queue = new AckQueue();
    queue.enqueue(unit(1)); // in flight
    queue.enqueue(unit(2));
    queue.enqueue(unit(3));
    queue.enqueue(unit(4)); // 冷启动积压 3 个
    // 首 ACK：暖机，积压 3 被豁免（不因回到容量 2 而被挤掉）
    const ack = queue.acknowledge({ type: 'response.unit.committed', input_id: 'unit_001' });
    expect(ack.send?.input_id).toBe('unit_002'); // 队列剩 [3,4]，豁免额度定格 2
    expect(queue.enqueue(unit(5)).dropped).toBeNull(); // 2+2=4 容量内
    expect(queue.enqueue(unit(6)).dropped).toBeNull();
    const overflow = queue.enqueue(unit(7)); // 超出 容量2+豁免2
    expect(overflow.dropped?.input_id).toBe('unit_003');
  });

  it('matches ACK by input_id and releases queued units in order', () => {
    const queue = new AckQueue();
    queue.enqueue(unit(1));
    queue.enqueue(unit(2));
    const ack1 = queue.acknowledge({ type: 'response.unit.committed', input_id: 'unit_001' });
    expect(ack1.isAck).toBe(true);
    expect(ack1.send?.input_id).toBe('unit_002');
    const ack2 = queue.acknowledge({ type: 'response.unit.committed', input_id: 'unit_002' });
    expect(ack2.send).toBeNull();
    expect(queue.isIdle).toBe(true);
  });

  it('falls back to unit_index reconstruction when input_id is missing', () => {
    const queue = new AckQueue();
    queue.enqueue(unit(1));
    queue.enqueue(unit(2));
    // 0 基 unit_index=0 → unit_001
    const ack = queue.acknowledge({ type: 'response.unit.committed', unit_index: 0 });
    expect(ack.send?.input_id).toBe('unit_002');
  });

  it('ignores non-matching or foreign ACKs', () => {
    const queue = new AckQueue();
    queue.enqueue(unit(1));
    expect(queue.acknowledge({ type: 'response.unit.committed', input_id: 'unit_999' }).send).toBeNull();
    expect(queue.acknowledge({ type: 'response.spoken.delta' }).isAck).toBe(false);
  });

  it('started 兜底：丢帧后 unit_index 重建的 id 对不上，但服务端为 in-flight 报过 started → 同 unit_index 的 committed 照样释放', () => {
    const queue = new AckQueue();
    queue.enqueue(unit(1)); // in flight
    // 首个 ACK（暖队列）：服务端第 0 拍 = unit_001
    queue.noteStarted({ input_id: 'unit_001', unit_index: 0 });
    expect(queue.acknowledge({ type: 'response.unit.committed', unit_index: 0 }).send).toBeNull();
    queue.enqueue(unit(2)); // in flight
    queue.enqueue(unit(3));
    queue.enqueue(unit(4));
    expect(queue.enqueue(unit(5)).dropped?.input_id).toBe('unit_003'); // 暖后容量 2：丢最旧
    // 服务端只收到过 unit_001 / unit_002 / unit_004…：它的 unit_index 是到达计数，重建 unit_index+1 在丢帧后必错
    queue.noteStarted({ input_id: 'unit_002', unit_index: 1 });
    expect(queue.acknowledge({ type: 'response.unit.committed', unit_index: 1 }).send?.input_id).toBe('unit_004');
    queue.noteStarted({ input_id: 'unit_004', unit_index: 2 }); // 重建 = unit_003 ≠ unit_004
    expect(queue.acknowledge({ type: 'response.unit.committed', unit_index: 2 }).send?.input_id).toBe('unit_005');
    queue.noteStarted({ input_id: 'unit_005', unit_index: 3 });
    expect(queue.acknowledge({ type: 'response.unit.committed', unit_index: 3 }).send).toBeNull();
    expect(queue.isIdle).toBe(true);
  });

  it('started 兜底：换代续号（首个 unit 是 unit_031、服务端 unit_index 从 0 起）照样释放；不是 in-flight 的 started / 别的拍的 committed 不算', () => {
    const queue = new AckQueue();
    const seq31 = unit(31);
    queue.enqueue(seq31);
    queue.enqueue(unit(32));
    // 没报过 started：重建 unit_001 ≠ unit_031，不释放
    expect(queue.acknowledge({ type: 'response.unit.committed', unit_index: 0 }).send).toBeNull();
    // 别的 input 的 started 不记
    queue.noteStarted({ input_id: 'unit_099', unit_index: 0 });
    expect(queue.acknowledge({ type: 'response.unit.committed', unit_index: 0 }).send).toBeNull();
    queue.noteStarted({ input_id: 'unit_031', unit_index: 0 });
    // 别的拍的 committed 不算
    expect(queue.acknowledge({ type: 'response.unit.committed', unit_index: 5 }).send).toBeNull();
    expect(queue.pendingInputId).toBe('unit_031');
    expect(queue.acknowledge({ type: 'response.unit.committed', unit_index: 0 }).send?.input_id).toBe('unit_032');
    // 换了 in-flight：上一条的 started 证据作废（同一个 unit_index 0 的迟到 committed 不会误放 unit_032）
    expect(queue.acknowledge({ type: 'response.unit.committed', unit_index: 0 }).send).toBeNull();
    expect(queue.pendingInputId).toBe('unit_032');
  });

  it('bypasses gating in plain mode (fc_duplex off) — red line §14.2', () => {
    const queue = new AckQueue({ fcDuplexEnabled: false });
    expect(queue.enqueue(unit(1)).send).not.toBeNull();
    expect(queue.enqueue(unit(2)).send).not.toBeNull();
    expect(queue.enqueue(unit(3)).send).not.toBeNull();
  });

  it('bypasses gating when disableUnitAck is set', () => {
    const queue = new AckQueue({ disableUnitAck: true });
    expect(queue.enqueue(unit(1)).send).not.toBeNull();
    expect(queue.enqueue(unit(2)).send).not.toBeNull();
  });

  it('drops everything after stop', () => {
    const queue = new AckQueue();
    queue.enqueue(unit(1));
    queue.stop();
    expect(queue.enqueue(unit(2)).send).toBeNull();
    expect(queue.acknowledge({ type: 'response.unit.committed', input_id: 'unit_001' }).send).toBeNull();
  });
});
