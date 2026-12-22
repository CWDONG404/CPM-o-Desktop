/**
 * - utils/promptSegments 与 @cpmo/protocol prompt-segments 逐条一致（前端镜像，防漂移）；
 * - 前端源码不对 @cpmo/protocol 做运行时依赖（protocol 编译成 CJS，浏览器加载不了：vitest 在 Node 里照样能过，
 *   只有真浏览器里整页起不来——2026-10-16 设置 › 系统提示词就这样白屏过一次）。只允许 import type / export type。
 */
import fs from 'node:fs';
import path from 'node:path';
import * as protocol from '@cpmo/protocol';
import { describe, expect, it } from 'vitest';
import * as local from '../src/utils/promptSegments';

const SRC = path.join(__dirname, '..', 'src');

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });
}

describe('与 @cpmo/protocol 一致', () => {
  it('段清单、工具路由键、全部键、回填指令键、后台键逐条相同', () => {
    expect(local.FOREGROUND_PROMPT_SEGMENTS).toEqual(protocol.FOREGROUND_PROMPT_SEGMENTS);
    expect(local.FOREGROUND_TOOL_HINT_SEGMENTS).toEqual(protocol.FOREGROUND_TOOL_HINT_SEGMENTS);
    expect(local.FOREGROUND_PROMPT_KEYS).toEqual(protocol.FOREGROUND_PROMPT_KEYS);
    expect(local.BACKFILL_SPEAK_DIRECTIVE_KEY).toBe(protocol.BACKFILL_SPEAK_DIRECTIVE_KEY);
    expect(local.BACKGROUND_PROMPT_FIELDS).toEqual(protocol.BACKGROUND_PROMPT_FIELDS);
    for (const segment of protocol.FOREGROUND_PROMPT_SEGMENTS) {
      for (const base of ['zh-CN', 'en'] as const) {
        expect(local.foregroundSegmentKey(segment.id, base)).toBe(protocol.foregroundSegmentKey(segment.id, base));
      }
    }
  });
});

describe('前端不运行时依赖 @cpmo/protocol', () => {
  it('src 下对 @cpmo/protocol 的导入一律是 import type / export type', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const text = fs.readFileSync(file, 'utf8');
      const named = /(import|export)\s+(type\s+)?\{[^}]*\}\s*from\s*'@cpm\/protocol'/g;
      for (const match of text.matchAll(named)) if (match[2] === undefined) offenders.push(path.relative(SRC, file));
      if (/import\s+(\*\s+as\s+\w+|\w+)\s+from\s*'@cpm\/protocol'/.test(text)) offenders.push(path.relative(SRC, file));
    }
    expect(offenders).toEqual([]);
  });
});
