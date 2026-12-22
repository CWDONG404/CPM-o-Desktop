/**
 * 规则闸 G1 入口硬闸单测（优先级门槛、过期丢弃、队列满丢、高优独立队列）。
 */
import { describe, expect, it } from 'vitest';
import { G1Gate } from '../src/plugins/rule-gate/g1';

const NOW = 1_000_000;

describe('G1Gate', () => {
  it('drops items below the priority threshold', () => {
    const gate = new G1Gate({ minPriority: 1 });
    expect(gate.admit({ id: 'a', priority: 0, createdAt: NOW }, NOW)).toBe('drop_low_priority');
    expect(gate.admit({ id: 'b', priority: 1, createdAt: NOW }, NOW)).toBe('pass');
  });

  it('drops expired items', () => {
    const gate = new G1Gate({ ttlMs: 100 });
    expect(gate.admit({ id: 'a', priority: 1, createdAt: NOW - 101 }, NOW)).toBe('drop_expired');
    expect(gate.admit({ id: 'b', priority: 1, createdAt: NOW - 100 }, NOW)).toBe('pass');
  });

  it('drops when the normal queue is full but keeps the high-priority queue independent', () => {
    const gate = new G1Gate({ maxQueue: 2, maxHighQueue: 2, highPriorityThreshold: 2 });
    expect(gate.admit({ id: 'n1', priority: 1, createdAt: NOW }, NOW)).toBe('pass');
    expect(gate.admit({ id: 'n2', priority: 1, createdAt: NOW }, NOW)).toBe('pass');
    expect(gate.admit({ id: 'n3', priority: 1, createdAt: NOW }, NOW)).toBe('drop_queue_full');
    // 普通队列满不影响高优独立队列
    expect(gate.admit({ id: 'h1', priority: 3, createdAt: NOW }, NOW)).toBe('pass');
    expect(gate.depth).toEqual({ normal: 2, high: 1 });
  });

  it('dequeues high-priority items first', () => {
    const gate = new G1Gate({ highPriorityThreshold: 2 });
    gate.admit({ id: 'n1', priority: 1, createdAt: NOW }, NOW);
    gate.admit({ id: 'h1', priority: 3, createdAt: NOW }, NOW);
    expect(gate.take()?.id).toBe('h1');
    expect(gate.take()?.id).toBe('n1');
    expect(gate.take()).toBeUndefined();
  });
});
