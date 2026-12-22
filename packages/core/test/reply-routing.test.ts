/**
 * 多管道结论路由单测（照 dev_feature reply_test.go 用例矩阵翻译）：
 * - 无标记：整段回最新管道，旧管道进 leftovers；
 * - 【回复:id】分段：各回各的，全/半角冒号；
 * - 未知 id：并入最新管道（宁可多说不静默丢）；
 * - stripReplyMarkers：标记绝不进口播文本；
 * - roster：单管道为空，多管道列 id+原话。
 */
import { describe, expect, it } from 'vitest';
import type { BrainFrontPipe } from '@cpmo/protocol';
import {
  buildPipeRoster,
  INCOMPLETE_REPLY_MARKER,
  routeReplies,
  stripReplyMarkers,
} from '../src/plugins/brain/reply-routing';

const pipes: BrainFrontPipe[] = [
  { toolCallId: 'call_a', message: '明天北京天气', createdAt: 1 },
  { toolCallId: 'call_b', message: '那上海呢', createdAt: 2 },
];

describe('routeReplies', () => {
  it('无标记：整段回最新管道，旧管道进 leftovers', () => {
    const routed = routeReplies('北京上海明天都是晴天。', pipes);
    expect(routed.replies).toEqual([{ toolCallId: 'call_b', text: '北京上海明天都是晴天。' }]);
    expect(routed.leftovers.map((pipe) => pipe.toolCallId)).toEqual(['call_a']);
  });

  it('【回复:id】分段：各回各的（全/半角冒号均可）', () => {
    const routed = routeReplies('【回复:call_a】北京晴。\n【回复：call_b】上海多云。', pipes);
    expect(routed.replies).toEqual([
      { toolCallId: 'call_a', text: '北京晴。' },
      { toolCallId: 'call_b', text: '上海多云。' },
    ]);
    expect(routed.leftovers).toEqual([]);
  });

  it('未知 id 的段并入最新管道，不丢', () => {
    const routed = routeReplies('【回复:call_zzz】神秘结论。', pipes);
    expect(routed.replies).toEqual([{ toolCallId: 'call_b', text: '神秘结论。' }]);
  });

  it('无管道：空结果（调用方走旧路径）', () => {
    expect(routeReplies('随便', [])).toEqual({ replies: [], leftovers: [] });
  });
});

describe('stripReplyMarkers / INCOMPLETE_REPLY_MARKER', () => {
  it('标记绝不进口播文本', () => {
    expect(stripReplyMarkers('【回复:call_a】北京晴。【回复：call_b】上海多云。')).toBe('北京晴。上海多云。');
  });
  it('半截标记可被识别（流式扣留用）', () => {
    expect(INCOMPLETE_REPLY_MARKER.test('结论是【回复:call_')).toBe(true);
    expect(INCOMPLETE_REPLY_MARKER.test('结论是【')).toBe(true);
    expect(INCOMPLETE_REPLY_MARKER.test('完整句子。')).toBe(false);
  });
});

describe('buildPipeRoster', () => {
  it('单管道不注入名单', () => {
    expect(buildPipeRoster(pipes.slice(0, 1))).toBe('');
  });
  it('多管道列出 id 与原话及路由约定', () => {
    const roster = buildPipeRoster(pipes);
    expect(roster).toContain('call_a');
    expect(roster).toContain('那上海呢');
    expect(roster).toContain('【回复:id】');
  });
});
