/**
 * 人脸迟滞状态机（§4 G2 选型：命中迟滞 2-3 帧 + 每人冷却）。
 *
 * 语义（按帧驱动，1fps 节奏）：
 * - 连续 hitFrames 帧命中同一人 → fire 一次（进入 present 态，不重复 fire）；
 * - 连续 clearFrames 帧未见该人 → 清除 present 态（下次再连续命中可再 fire）；
 * - 每人冷却 cooldownMs：即使清除后再命中，冷却期内也不 fire（防打招呼刷屏）；
 * - abstain（相似度居中弃权）不计命中也不计未见——状态原地保持。
 *
 * 纯逻辑、无 IO，可单测。
 */

export interface FaceHysteresisOptions {
  hitFrames: number;
  clearFrames: number;
  cooldownMs: number;
}

export interface FaceFrameObservation {
  personId: string;
  personName: string;
  similarity: number;
}

export interface FaceFire {
  personId: string;
  personName: string;
  similarity: number;
}

interface PersonState {
  name: string;
  consecutiveHits: number;
  missedFrames: number;
  present: boolean;
  lastFiredAt: number;
}

export class FaceHysteresis {
  private readonly states = new Map<string, PersonState>();

  constructor(private readonly options: () => FaceHysteresisOptions) {}

  /**
   * 推进一帧：hits = 本帧命中的人；abstained = 本帧弃权的人（状态冻结）。
   * 返回本帧应 fire 的人（连续命中数刚达标 && present=false && 不在冷却期）。
   */
  observe(hits: FaceFrameObservation[], abstainedIds: string[] = [], now: number = Date.now()): FaceFire[] {
    const { hitFrames, clearFrames, cooldownMs } = this.options();
    const hitIds = new Set(hits.map((hit) => hit.personId));
    const frozenIds = new Set(abstainedIds);
    const fires: FaceFire[] = [];

    for (const hit of hits) {
      const state = this.states.get(hit.personId) ?? {
        name: hit.personName,
        consecutiveHits: 0,
        missedFrames: 0,
        present: false,
        // 哨兵：从未 fire 过（不能用 0——测试/回放场景 now 可能是小时间戳）
        lastFiredAt: Number.NEGATIVE_INFINITY,
      };
      state.name = hit.personName;
      state.consecutiveHits += 1;
      state.missedFrames = 0;
      if (!state.present && state.consecutiveHits >= hitFrames) {
        state.present = true;
        if (now - state.lastFiredAt >= cooldownMs) {
          state.lastFiredAt = now;
          fires.push({ personId: hit.personId, personName: hit.personName, similarity: hit.similarity });
        }
      }
      this.states.set(hit.personId, state);
    }

    // 未命中的人推进 missed 计数（弃权者冻结不动）
    for (const [personId, state] of this.states) {
      if (hitIds.has(personId) || frozenIds.has(personId)) continue;
      state.consecutiveHits = 0;
      state.missedFrames += 1;
      if (state.present && state.missedFrames >= clearFrames) {
        state.present = false;
      }
    }
    return fires;
  }

  /** 某人当前是否在场（present 态）。 */
  isPresent(personId: string): boolean {
    return this.states.get(personId)?.present === true;
  }

  reset(): void {
    this.states.clear();
  }
}
