/**
 * 桌宠手势的纯判定（src/pet/gestures.ts）：
 * - 拖拽阈值按「按下以来累计位移」算（原桌宠按单个 mousemove 算，慢拖每次 1–2px 永远起不了拖）；
 * - 水平翻转信号：窗口右缘越过工作区 → 左对齐；内容左移（角色贴左缘）→ 左对齐；内容右移（角色贴右缘）→ 回右对齐；迟滞 24px。
 */
import { describe, expect, it } from 'vitest';
import { DRAG_THRESHOLD_PX, FLIP_HYSTERESIS_PX, exceedsDragThreshold, hFlipSignal, nextHFlipped } from '../src/pet/gestures';

describe('拖拽阈值（累计位移）', () => {
  it('慢拖：每次 1px，累计到 4px 就算拖动', () => {
    let accX = 0;
    let started = false;
    for (let step = 0; step < DRAG_THRESHOLD_PX; step += 1) {
      accX += 1;
      started = exceedsDragThreshold(accX, 0);
    }
    expect(started).toBe(true);
  });

  it('按下后抖一下又回原位：净位移小于阈值仍算点击', () => {
    expect(exceedsDragThreshold(3, 0)).toBe(false);
    expect(exceedsDragThreshold(2, -1)).toBe(false);
    expect(exceedsDragThreshold(2, 2)).toBe(true);
    expect(exceedsDragThreshold(-4, 0)).toBe(true);
  });
});

describe('水平翻转（UI 跟随角色所在侧）', () => {
  it('窗口右缘越过工作区 → 左对齐', () => {
    expect(hFlipSignal(1600, 1512, 0)).toBeGreaterThan(0);
    expect(nextHFlipped(false, hFlipSignal(1600, 1512, 0))).toBe(true);
  });

  it('窗口完整在工作区内、没有平移 → 右对齐（迟滞带内保持原状）', () => {
    expect(nextHFlipped(true, hFlipSignal(1000, 1512, 0))).toBe(false);
    expect(nextHFlipped(true, hFlipSignal(1512 - FLIP_HYSTERESIS_PX + 1, 1512, 0))).toBe(true);
    expect(nextHFlipped(false, hFlipSignal(1512, 1512, 0))).toBe(false);
  });

  it('内容左移（角色贴屏幕左缘）→ 左对齐贴着角色', () => {
    expect(nextHFlipped(false, hFlipSignal(588, 1512, -120))).toBe(true);
  });

  it('内容右移（角色贴屏幕右缘）→ 回默认右对齐', () => {
    expect(nextHFlipped(true, hFlipSignal(1512, 1512, 110))).toBe(false);
  });
});
