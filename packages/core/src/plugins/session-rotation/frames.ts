/**
 * session.rotation 下行帧的组装（纯函数）：阶段 / 代次 / 占用率 / 是否阻塞 + 可选字段（exactOptionalPropertyTypes：
 * 未定义的键不写入）。前端按 phase 出文案（六语），error 原样透出。
 */
import { SESSION_ROTATION_MESSAGE_TYPE, type RotationPhase, type RotationStrategy, type RotationTrigger, type SessionRotationMessage } from '@cpmo/protocol';

export type RotationFrameExtra = Partial<Omit<SessionRotationMessage, 'type' | 'phase' | 'ts' | 'ratio'>>;

export interface RotationFrameDefaults {
  phase: RotationPhase;
  generation: number;
  ratio: number;
  blocking: boolean;
  trigger?: RotationTrigger;
  strategy?: RotationStrategy;
  /** 本次切换的目标媒体模式（中途启用视频时全程携带）。 */
  mediaMode?: 'audio' | 'video';
  ts: number;
}

export function buildRotationFrame(defaults: RotationFrameDefaults, extra: RotationFrameExtra = {}): SessionRotationMessage {
  const trigger = extra.trigger ?? defaults.trigger;
  const strategy = extra.strategy ?? defaults.strategy;
  const mediaMode = extra.mediaMode ?? defaults.mediaMode;
  return {
    type: SESSION_ROTATION_MESSAGE_TYPE,
    phase: defaults.phase,
    generation: extra.generation ?? defaults.generation,
    ratio: Math.max(0, defaults.ratio),
    blocking: extra.blocking ?? defaults.blocking,
    ...(trigger !== undefined ? { trigger } : {}),
    ...(strategy !== undefined ? { strategy } : {}),
    ...(extra.error !== undefined ? { error: extra.error } : {}),
    ...(extra.memoryChars !== undefined ? { memoryChars: extra.memoryChars } : {}),
    ...(extra.deltaChars !== undefined ? { deltaChars: extra.deltaChars } : {}),
    ...(extra.latencyMs !== undefined ? { latencyMs: extra.latencyMs } : {}),
    ...(mediaMode !== undefined ? { mediaMode } : {}),
    ts: defaults.ts,
  };
}
