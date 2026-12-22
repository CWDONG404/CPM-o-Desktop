import { describe, expect, it } from 'vitest';
import type { ForegroundToolMessage, WireEventRecord } from '@cpmo/protocol';
import { foregroundToolSubject, mergeForegroundTool, rebuildForegroundTools } from '../src/store/foregroundTools';

const frame = (patch: Partial<ForegroundToolMessage>): ForegroundToolMessage => ({ type: 'foreground.tool', toolCallId: 'tc_1', name: 'web_search', status: 'running', ts: 100, ...patch });

describe('coding 前台：MiniCPM-o 5.5 自己调的前台工具', () => {
  it('同一调用：位置留在开始那刻，状态和结果取最新，参数不丢', () => {
    const list = mergeForegroundTool(mergeForegroundTool([], frame({ args: '{"query":"北京天气"}' })), frame({ status: 'done', result: '晴', ts: 900 }));
    expect(list).toEqual([expect.objectContaining({ status: 'done', result: '晴', ts: 100, args: '{"query":"北京天气"}' })]);
  });

  it('台账回灌：脏行 / 别的帧跳过', () => {
    const record = (eventType: string, eventJson: string): WireEventRecord => ({ eventType, eventJson }) as unknown as WireEventRecord;
    const list = rebuildForegroundTools([
      record('foreground.tool', JSON.stringify(frame({ name: 'get_current_time', status: 'recovered', reason: 'O5ToolDeserializeError' }))),
      record('foreground.tool', '{oops'),
      record('foreground.tool', JSON.stringify({ ...frame({}), status: 'weird' })),
      record('delegation.action', JSON.stringify(frame({ toolCallId: 'x' }))),
    ]);
    expect(list).toEqual([expect.objectContaining({ name: 'get_current_time', status: 'recovered' })]);
  });

  it('一行里显示的参数要点：搜索词 / 算式 / 网址；截断的 JSON 显示原文', () => {
    expect(foregroundToolSubject({ name: 'web_search', args: '{"query":"北京天气","maxResults":3}' })).toBe('北京天气');
    expect(foregroundToolSubject({ name: 'calculate', args: '{"expression":"2+3"}' })).toBe('2+3');
    expect(foregroundToolSubject({ name: 'x', args: '{"a":1' })).toBe('{"a":1');
    expect(foregroundToolSubject({ name: 'get_current_time' })).toBeUndefined();
  });
});
