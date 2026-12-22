/**
 * 桌宠手势（自原桌宠 PetCanvas / OrbCanvas 抽出的同一套逻辑，Live2D 与 orb 共用；契约 docs/desktop-pet.md §1 / §4）。
 *
 * - 穿透路由（usePassthroughRouting，PetApp 全局挂一次）：壳每 ~30Hz 推光标（onCursor 屏幕坐标 + 窗口左上），光标在窗口内时
 *   按「角色命中（alpha mask / orb 圆）或 [data-interactive] 元素」决定 pet_set_passthrough；进入命中区立即拦截，离开延迟
 *   80ms 才恢复穿透（迟滞，防轮廓边缘高频切换）。光标出了窗口由壳直接开穿透，页面把记账置「未知」，回到窗口内第一次判定必发。
 *   窗口没在穿透时页内 mousemove 同样参与判定（频率更高）；拖拽中不改穿透（壳同样不改）。
 * - 右键（usePetContextMenu，PetApp 全局挂一次）：只在命中角色时按鼠标方案分派；状态条（[data-pet-menu]）上右键直接弹菜单
 *   （角色加载失败、看不见角色时的设置入口）；气泡 / 按钮上的右键不处理，输入框保留系统默认菜单；其余位置吞掉 WebView 默认菜单
 *   （「重新载入」会把会话一起刷掉）。
 * - 拖拽（usePetDrag，各渲染器挂在自己的画布上）：按住角色拖动 = 移动窗口；按下以来**累计**位移 < 4px 视为点击
 *   （原桌宠按单个 mousemove 算，慢拖会被当点击）；按下状态同步记下、窗口布局异步补齐（原桌宠 await 布局期间松手会丢点击）；
 *   位移按 movementX/Y 累加（窗口跟着动时 client 坐标不变）；pet_move_to 按动画帧合并（每帧至多一次）。
 *   贴顶翻转：期望的角色顶高于非翻转布局的上限时，气泡区翻到角色下方（窗口同步下移补偿，角色在屏幕上不动）；
 *   贴边：窗口钳在全部显示器工作区的水平并集内，越界量转成窗口内的内容平移（hShift），角色继续跟手直到贴住屏幕缘；
 *   UI 水平翻转（hFlipped）跟随角色所在侧：窗口右缘越过工作区或内容左移（角色贴左缘）→ 左对齐，内容右移 → 右对齐。
 *   松手：pet_drag_end（壳把 y 钳进工作区并落盘）后按新位置重算 hFlipped；平移量落盘（localStorage，见 PetApp）。
 *   平移看门狗：非拖拽期角色必须完整留在窗口内（动作摆动 / 缩放变化可能让它伸出窗口缘），只回收不放大，收敛后落盘。
 */
import { useEffect, useRef, type MutableRefObject, type RefObject } from 'react';
import type { PetLayout, PetShell } from './shell';

/** 页面与渲染器之间的指针状态（PetApp 持有，渲染器写入命中函数与拖拽状态）。 */
export interface PetPointerBridge {
  /** 当前角色的命中测试（窗口 client 坐标）；没有角色 / 还没加载 = null。 */
  hitPet: ((clientX: number, clientY: number) => boolean) | null;
  /** 拖拽进行中（穿透路由此时不动）。 */
  dragging: boolean;
  /** 穿透记账置「未知」：下一次判定必发（角色切换时用）。 */
  resetPassthrough(): void;
}

export function createPointerBridge(): PetPointerBridge {
  return { hitPet: null, dragging: false, resetPassthrough: () => undefined };
}

/** 渲染器提供给拖拽的角色几何（画布内 CSS 坐标）。 */
export interface PetDragTarget {
  hitTest(x: number, y: number): boolean;
  /** 角色可见轮廓左右缘；requireMask=true 时只认像素实测（看门狗用：兜底包围盒远宽于可见角色，据它校正会误清零平移）。 */
  charExtent(requireMask: boolean): { left: number; right: number } | null;
  /** 点按反馈（Live2D 播点按动作 / orb 脉冲）。 */
  tapFeedback(): void;
  /** 贴边安全边距（Live2D 动作会横向摆动，留余量防滑出窗口）。 */
  edgeMargin: number;
}

/** 拖拽判定阈值：按下以来累计位移小于它视为点击。 */
export const DRAG_THRESHOLD_PX = 4;
/** 翻转迟滞，避免临界点抖动。 */
export const FLIP_HYSTERESIS_PX = 24;
/** 穿透迟滞（ms）：离开命中区后延迟恢复穿透。 */
const PASSTHROUGH_LEAVE_MS = 80;
/** 拖拽中空白宽度重测节流（ms）。 */
const BLANK_REMEASURE_MS = 120;
/** 拖拽中工作区刷新节流（ms；跨屏拖拽时翻转 / 贴边参照跟随窗口所在显示器）。 */
const AREA_REFRESH_MS = 300;
/** 壳 onLayout（窗口 Moved / Resized）后重算水平翻转的去抖（ms）。 */
const LAYOUT_SYNC_DEBOUNCE_MS = 150;

/** 累计位移是否越过拖拽阈值（纯函数）。 */
export function exceedsDragThreshold(accX: number, accY: number): boolean {
  return Math.abs(accX) + Math.abs(accY) >= DRAG_THRESHOLD_PX;
}

/**
 * 水平翻转信号（纯函数）：> 0 → UI 应左对齐；< −迟滞 → 应右对齐；之间保持。
 * 窗口右缘越过所在显示器工作区 → 左对齐（右侧会被裁）；内容左移（角色贴左缘）→ 左对齐贴着角色；
 * 内容右移（角色贴右缘）→ 信号减去平移量，回默认右对齐贴着角色。
 */
export function hFlipSignal(windowRight: number, workAreaRight: number, shift: number): number {
  const signal = windowRight - workAreaRight - shift;
  return shift < 0 ? Math.max(1, signal) : signal;
}

/** 按信号与迟滞给出下一个水平翻转状态。 */
export function nextHFlipped(current: boolean, signal: number): boolean {
  if (!current && signal > 0) return true;
  if (current && signal < -FLIP_HYSTERESIS_PX) return false;
  return current;
}

// ─── 穿透路由 ────────────────────────────────────────────────

function overInteractive(clientX: number, clientY: number, target?: EventTarget | null): boolean {
  if (target instanceof Element && target.closest('[data-interactive]') !== null) return true;
  const element = document.elementFromPoint(clientX, clientY);
  return element !== null && element.closest('[data-interactive]') !== null;
}

export function usePassthroughRouting(shell: PetShell, pointer: MutableRefObject<PetPointerBridge>): void {
  useEffect(() => {
    /** 当前穿透状态；null = 未知（启动 / 光标出窗口后 / 角色切换后），下一次判定必发。 */
    let passthrough: boolean | null = null;
    let leaveTimer: number | undefined;
    const clearLeave = (): void => {
      if (leaveTimer !== undefined) {
        window.clearTimeout(leaveTimer);
        leaveTimer = undefined;
      }
    };
    const apply = (ignore: boolean): void => {
      if (passthrough === ignore) return;
      passthrough = ignore;
      shell.setPassthrough(ignore);
    };
    /** 带迟滞的切换：关穿透即时，开穿透延迟 PASSTHROUGH_LEAVE_MS。 */
    const request = (ignore: boolean): void => {
      if (!ignore) {
        clearLeave();
        apply(false);
        return;
      }
      if (passthrough === true || leaveTimer !== undefined) return;
      leaveTimer = window.setTimeout(() => {
        leaveTimer = undefined;
        apply(true);
      }, PASSTHROUGH_LEAVE_MS);
    };
    const hitAt = (clientX: number, clientY: number, target?: EventTarget | null): boolean =>
      overInteractive(clientX, clientY, target) || pointer.current.hitPet?.(clientX, clientY) === true;

    // 角色切换：记账置「未知」，下一次光标判定（新 mask 就绪后按新轮廓）必发，旧 mask 留下的穿透状态不会卡住新角色
    pointer.current.resetPassthrough = () => {
      clearLeave();
      passthrough = null;
    };
    const offCursor = shell.onCursor((sx, sy, wx, wy) => {
      if (pointer.current.dragging) return;
      const x = sx - wx;
      const y = sy - wy;
      if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) {
        // 光标在窗口外：壳已直接开穿透（契约 §4），记成「未知」
        clearLeave();
        passthrough = null;
        return;
      }
      request(!hitAt(x, y));
    });
    const onMove = (event: MouseEvent): void => {
      if (pointer.current.dragging) return;
      request(!hitAt(event.clientX, event.clientY, event.target));
    };
    const onLeave = (): void => {
      if (pointer.current.dragging) return;
      clearLeave();
      apply(true);
    };
    window.addEventListener('mousemove', onMove);
    document.documentElement.addEventListener('mouseleave', onLeave);
    return () => {
      clearLeave();
      offCursor();
      window.removeEventListener('mousemove', onMove);
      document.documentElement.removeEventListener('mouseleave', onLeave);
      pointer.current.resetPassthrough = () => undefined;
    };
  }, [shell, pointer]);
}

// ─── 右键 ────────────────────────────────────────────────────

export interface PetContextMenuHandlers {
  /** 命中角色的右键：按鼠标方案分派（菜单 / 结束会话）。 */
  onSecondary(): void;
  /** 状态条上的右键：直接弹菜单。 */
  onMenu(): void;
}

export function usePetContextMenu(pointer: MutableRefObject<PetPointerBridge>, handlers: PetContextMenuHandlers): void {
  const latest = useRef(handlers);
  latest.current = handlers;
  useEffect(() => {
    const onContextMenu = (event: MouseEvent): void => {
      const element = event.target instanceof Element ? event.target : null;
      // 输入框保留系统默认菜单（拷贝 / 粘贴）
      if (element?.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]')) return;
      event.preventDefault();
      if (element?.closest('[data-pet-menu]')) {
        latest.current.onMenu();
        return;
      }
      if (element?.closest('[data-interactive]')) return;
      if (pointer.current.hitPet?.(event.clientX, event.clientY) === true) latest.current.onSecondary();
    };
    window.addEventListener('contextmenu', onContextMenu);
    return () => window.removeEventListener('contextmenu', onContextMenu);
  }, [pointer]);
}

// ─── 拖拽 ────────────────────────────────────────────────────

export interface PetDragOptions {
  shell: PetShell;
  pointer: MutableRefObject<PetPointerBridge>;
  canvasRef: RefObject<HTMLElement>;
  wrapRef: RefObject<HTMLDivElement>;
  targetRef: MutableRefObject<PetDragTarget | null>;
  /** 气泡区翻转（角色贴顶时气泡在下方）。 */
  flipped: boolean;
  onFlipChange(flipped: boolean): void;
  /** 气泡区水平翻转（UI 左对齐）。 */
  hFlipped: boolean;
  onHFlipChange(hFlipped: boolean): void;
  /** 当前贴边内容平移（px，正 = 内容右移；PetApp 持有真值）。 */
  getHShift(): number;
  /** 更新内容平移；commit=true（拖拽结束 / 看门狗收敛）时落盘。 */
  onHShift(px: number, commit: boolean): void;
  onTap(): void;
}

interface DragGeometry {
  workAreaY: number;
  workAreaRight: number;
  virtualMinX: number;
  virtualMaxRight: number;
  winW: number;
  /** 起点的虚拟窗口 x（= 窗口 x + 当时的内容平移；「若允许出屏」时窗口该在的位置）。 */
  virtX0: number;
  /** 起点的角色顶（屏幕 y）。 */
  petTop0: number;
}

interface DragState {
  /** 窗口布局（按下后异步补齐；补齐前只累计位移）。 */
  geo: DragGeometry | null;
  moved: boolean;
  /** 按下以来累计位移（movementX/Y 之和）。 */
  accX: number;
  accY: number;
  winX: number;
  winY: number;
  shift: number;
  /** 未平移时角色左 / 右侧的窗口空白宽度（平移量上限）。 */
  blankL: number;
  blankR: number;
  blankAt: number;
  areaAt: number;
}

export function usePetDrag(options: PetDragOptions): void {
  const latest = useRef(options);
  latest.current = options;
  const flippedRef = useRef(options.flipped);
  flippedRef.current = options.flipped;
  const hFlippedRef = useRef(options.hFlipped);
  hFlippedRef.current = options.hFlipped;

  useEffect(() => {
    const canvas = options.canvasRef.current;
    if (canvas === null) return undefined;
    let drag: DragState | null = null;
    let movePending: { x: number; y: number } | null = null;
    let moveFrame = 0;
    let layoutTimer: number | undefined;

    const opts = (): PetDragOptions => latest.current;
    const setDragging = (on: boolean): void => {
      opts().pointer.current.dragging = on;
    };
    /** 气泡区高度 = 窗口高 − 角色画布高。 */
    const overlayHeight = (): number => window.innerHeight - (opts().wrapRef.current?.clientHeight ?? 0);

    /** 角色可见轮廓左右缘（窗口坐标）。 */
    const charRectInWindow = (requireMask: boolean): { left: number; right: number } | null => {
      const rect = opts().canvasRef.current?.getBoundingClientRect();
      const extent = opts().targetRef.current?.charExtent(requireMask) ?? null;
      if (rect === undefined || extent === null || !(extent.right > extent.left)) return null;
      return { left: Math.round(extent.left + rect.left), right: Math.round(extent.right + rect.left) };
    };
    /** 角色两侧空白宽度（未平移基准，扣安全边距）= 内容平移量的上限。 */
    const measureBlanks = (shiftNow: number): { blankL: number; blankR: number } | null => {
      const rect = charRectInWindow(false);
      if (rect === null) return null;
      const margin = opts().targetRef.current?.edgeMargin ?? 0;
      return {
        blankL: Math.max(0, Math.round(rect.left - shiftNow) - margin),
        blankR: Math.max(0, Math.round(window.innerWidth - (rect.right - shiftNow)) - margin),
      };
    };

    const scheduleMove = (x: number, y: number): void => {
      movePending = { x, y };
      if (moveFrame !== 0) return;
      moveFrame = window.requestAnimationFrame(() => {
        moveFrame = 0;
        const target = movePending;
        movePending = null;
        if (target !== null) opts().shell.moveTo(target.x, target.y);
      });
    };
    const flushMove = (): void => {
      if (moveFrame !== 0) {
        window.cancelAnimationFrame(moveFrame);
        moveFrame = 0;
      }
      const target = movePending;
      movePending = null;
      if (target !== null) opts().shell.moveTo(target.x, target.y);
    };

    const setHFlip = (next: boolean): void => {
      if (next === hFlippedRef.current) return;
      hFlippedRef.current = next;
      opts().onHFlipChange(next);
    };
    /** 按壳给的当前布局重算水平翻转（松手后 / 窗口被壳挪动后）。 */
    const syncHFlipFromLayout = (layout: PetLayout): void => {
      const signal = hFlipSignal(layout.x + layout.width, layout.workAreaX + layout.workAreaW, opts().getHShift());
      setHFlip(nextHFlipped(hFlippedRef.current, signal));
    };

    const step = (state: DragState): void => {
      const geo = state.geo;
      if (geo === null) return;
      const o = opts();
      const overlay = overlayHeight();
      // 竖直：锚定角色顶（屏幕 y），期望位置高于非翻转布局的上限时翻转气泡区（窗口同步补偿，角色不跳）
      const desiredPetTop = geo.petTop0 + state.accY;
      const unflippedLimit = geo.workAreaY + overlay;
      let nextFlipped = flippedRef.current;
      if (!nextFlipped && desiredPetTop < unflippedLimit - FLIP_HYSTERESIS_PX) nextFlipped = true;
      else if (nextFlipped && desiredPetTop > unflippedLimit + FLIP_HYSTERESIS_PX) nextFlipped = false;
      if (nextFlipped !== flippedRef.current) {
        flippedRef.current = nextFlipped;
        o.onFlipChange(nextFlipped);
      }
      state.winY = nextFlipped ? desiredPetTop : desiredPetTop - overlay;
      // 水平：窗口钳在全部显示器工作区的水平并集内，越界量转为内容平移
      const virtX = geo.virtX0 + state.accX;
      const minX = geo.virtualMinX;
      const maxX = Math.max(minX, geo.virtualMaxRight - geo.winW);
      state.winX = Math.min(Math.max(virtX, minX), maxX);
      const now = Date.now();
      if (now - state.blankAt > BLANK_REMEASURE_MS) {
        // 角色动作会横向摆动：空白宽度周期重测（陈旧上限曾让角色被平移出窗口缘）
        state.blankAt = now;
        const blanks = measureBlanks(state.shift);
        if (blanks !== null) {
          state.blankL = blanks.blankL;
          state.blankR = blanks.blankR;
        }
      }
      if (now - state.areaAt > AREA_REFRESH_MS) {
        state.areaAt = now;
        void o.shell.getLayout().then((layout) => {
          if (drag !== state || state.geo === null) return;
          state.geo.workAreaY = layout.workAreaY;
          state.geo.workAreaRight = layout.workAreaX + layout.workAreaW;
        });
      }
      const shift = Math.min(Math.max(virtX - state.winX, -state.blankL), state.blankR);
      setHFlip(nextHFlipped(hFlippedRef.current, hFlipSignal(state.winX + geo.winW, geo.workAreaRight, shift)));
      scheduleMove(state.winX, state.winY);
      if (shift !== state.shift) {
        state.shift = shift;
        o.onHShift(shift, false);
      }
    };

    const initGeometry = (state: DragState, layout: PetLayout): void => {
      const shift0 = opts().getHShift();
      state.geo = {
        workAreaY: layout.workAreaY,
        workAreaRight: layout.workAreaX + layout.workAreaW,
        virtualMinX: layout.virtualMinX,
        virtualMaxRight: layout.virtualMaxRight,
        winW: layout.width,
        virtX0: layout.x + shift0,
        petTop0: flippedRef.current ? layout.y : layout.y + overlayHeight(),
      };
      state.winX = layout.x;
      state.winY = layout.y;
      state.shift = shift0;
      const blanks = measureBlanks(shift0) ?? { blankL: 0, blankR: 0 };
      state.blankL = blanks.blankL;
      state.blankR = blanks.blankR;
      state.blankAt = Date.now();
      state.areaAt = Date.now();
      // 布局回来前已越过阈值：补走一步，追上累计位移
      if (state.moved) step(state);
    };

    const finish = (state: DragState, asClick: boolean): void => {
      drag = null;
      setDragging(false);
      const o = opts();
      if (!state.moved) {
        if (asClick) {
          o.targetRef.current?.tapFeedback();
          o.onTap();
        }
        return;
      }
      if (!o.shell.native) return; // 浏览器里窗口挪不动：拖动只用来区分点击
      flushMove();
      o.onHShift(state.shift, true); // 平移量落盘（含归零），重启恢复
      void o.shell.dragEnd().then(async () => syncHFlipFromLayout(await opts().shell.getLayout()));
    };

    const onDown = (event: MouseEvent): void => {
      if (event.button !== 0) return;
      const o = opts();
      const rect = canvas.getBoundingClientRect();
      if (o.targetRef.current?.hitTest(event.clientX - rect.left, event.clientY - rect.top) !== true) return;
      const state: DragState = { geo: null, moved: false, accX: 0, accY: 0, winX: 0, winY: 0, shift: o.getHShift(), blankL: 0, blankR: 0, blankAt: 0, areaAt: 0 };
      drag = state;
      setDragging(true);
      if (!o.shell.native) return;
      void o.shell.getLayout().then((layout) => {
        if (drag === state) initGeometry(state, layout);
      });
    };
    const onMove = (event: MouseEvent): void => {
      const state = drag;
      if (state === null) return;
      // 松手事件丢了（窗口失焦等）：按钮已不在按着，按松手收尾，免得窗口无按键地跟着光标走
      if ((event.buttons & 1) === 0) {
        finish(state, false);
        return;
      }
      state.accX += event.movementX || 0;
      state.accY += event.movementY || 0;
      if (!state.moved) {
        if (!exceedsDragThreshold(state.accX, state.accY)) return;
        state.moved = true;
      }
      if (opts().shell.native) step(state);
    };
    const onUp = (event: MouseEvent): void => {
      if (event.button !== 0 || drag === null) return;
      finish(drag, true);
    };
    const onBlur = (): void => {
      if (drag !== null) finish(drag, false);
    };

    canvas.addEventListener('mousedown', onDown);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('blur', onBlur);
    // 壳挪动 / 改尺寸后（缩放变化、显示器变化）按新位置重算水平翻转；拖拽中由拖拽自己算
    const offLayout = options.shell.onLayout(() => {
      if (!opts().shell.native) return;
      if (layoutTimer !== undefined) window.clearTimeout(layoutTimer);
      layoutTimer = window.setTimeout(() => {
        layoutTimer = undefined;
        if (drag !== null) return;
        void opts().shell.getLayout().then((layout) => {
          if (drag === null) syncHFlipFromLayout(layout);
        });
      }, LAYOUT_SYNC_DEBOUNCE_MS);
    });
    // 平移看门狗：非拖拽期角色必须完整留在窗口内，周期实测角色缘并只回收（向 0 方向修正）平移量，收敛后落盘
    const watchdog = window.setInterval(() => {
      if (drag !== null) return;
      const shift = opts().getHShift();
      if (shift === 0) return;
      const rect = charRectInWindow(true);
      if (rect === null) return;
      const width = window.innerWidth;
      let next = shift;
      if (rect.right > width - 4) next = shift - (rect.right - (width - 4));
      else if (rect.left < 4) next = shift + (4 - rect.left);
      next = shift > 0 ? Math.max(0, Math.min(shift, next)) : Math.min(0, Math.max(shift, next));
      if (Math.abs(next - shift) >= 2) opts().onHShift(next, true);
    }, 500);

    return () => {
      window.clearInterval(watchdog);
      if (layoutTimer !== undefined) window.clearTimeout(layoutTimer);
      if (moveFrame !== 0) window.cancelAnimationFrame(moveFrame);
      offLayout();
      canvas.removeEventListener('mousedown', onDown);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('blur', onBlur);
      if (drag !== null) setDragging(false);
      drag = null;
    };
    // 画布 / 壳在组件生命周期内不变：只挂一次，回调经 latest 读最新值
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}
