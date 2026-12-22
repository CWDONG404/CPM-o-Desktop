// 透明动图负责绘制；拖拽用整组高度定位，点击只命中球体。
import { useEffect, useRef, useState } from 'react';
import { usePetDrag, type PetDragOptions, type PetDragTarget } from '../gestures';
import type { PetStatus } from '../status';

interface Props extends Omit<PetDragOptions, 'canvasRef' | 'wrapRef' | 'targetRef'> {
  status: PetStatus;
  muted: boolean;
  heldByMain: boolean;
  reduceMotion: boolean;
  followMouse: boolean;
  followRange: number;
  showHitArea: boolean;
  size: number;
}

function clipFor(status: PetStatus, muted: boolean, heldByMain: boolean) {
  if (heldByMain) return 'scene';
  switch (status) {
    case 'connecting': return muted ? 'enter' : 'prelisten';
    case 'listening': return muted ? 'greeting' : 'listening';
    case 'speaking': return 'speaking';
    case 'thinking':
    case 'tool': return muted ? 'thinking' : 'mic-thinking';
    default: return 'idle';
  }
}

// 一次性片段播完后转到对应的循环；真实会话状态改变时立即取消计时。
const nextClip: Partial<Record<ReturnType<typeof clipFor>, [number, string]>> = {
  enter: [2200, 'greeting'],
  prelisten: [8000, 'mic-thinking'],
  listening: [8000, 'mic-thinking'],
};

function OrbArt({ clip }: { clip: ReturnType<typeof clipFor> | 'still' }) {
  const [finished, setFinished] = useState(false);
  const [cycle, setCycle] = useState(0);
  useEffect(() => {
    if (clip !== 'speaking' && clip !== 'thinking') return undefined;
    const period = clip === 'speaking' ? 3200 : 2600;
    const timer = window.setInterval(() => setCycle((n) => n + 1), period);
    return () => window.clearInterval(timer);
  }, [clip]);
  useEffect(() => {
    const next = clip === 'still' ? undefined : nextClip[clip];
    if (!next) return undefined;
    const timer = window.setTimeout(() => setFinished(true), next[0]);
    return () => window.clearTimeout(timer);
  }, [clip]);
  const name = finished && clip !== 'still' ? nextClip[clip]?.[1] ?? clip : clip;
  return <img key={cycle} className="orb-art" data-still={clip === 'still'} src={`/pet/orb-art/${name}.webp`} alt="" draggable={false} />;
}

export function OrbCanvas({ status, muted, heldByMain, reduceMotion, followMouse, followRange, showHitArea, size, ...drag }: Props): JSX.Element {
  const { pointer, shell } = drag;
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const targetRef = useRef<PetDragTarget | null>(null);
  const clip = reduceMotion ? 'still' : clipFor(status, muted, heldByMain);
  const radius = Math.min(size / 2, size * 0.42 + 5);
  targetRef.current = {
    hitTest: (x, y) => size > 0 && Math.hypot(x - size / 2, y - size / 2) <= radius,
    charExtent: () => ({ left: 0, right: size }),
    tapFeedback: () => {
      if (!reduceMotion) canvasRef.current?.animate([{ scale: '1' }, { scale: '0.94' }, { scale: '1' }], { duration: 200 });
    },
    edgeMargin: 0,
  };

  useEffect(() => {
    const bridge = pointer.current;
    const hit = (x: number, y: number): boolean => {
      const rect = canvasRef.current?.getBoundingClientRect();
      return !!rect && targetRef.current?.hitTest(x - rect.left, y - rect.top) === true;
    };
    bridge.hitPet = hit;
    bridge.resetPassthrough();
    return () => {
      if (bridge.hitPet === hit) bridge.hitPet = null;
    };
  }, [pointer]);

  useEffect(() => {
    const target = canvasRef.current;
    if (!target || !followMouse || reduceMotion) return undefined;
    const off = shell.onCursor((sx, sy, wx, wy) => {
      const rect = target.getBoundingClientRect();
      const dx = sx - wx - rect.left - rect.width / 2;
      const dy = sy - wy - rect.top - rect.height / 2;
      const distance = Math.hypot(dx, dy);
      const fade = followRange >= 1500 ? 1 : Math.max(0, Math.min(1, (followRange - distance) / (followRange * 0.3)));
      const factor = 2 * fade / Math.max(100, distance);
      target.style.setProperty('--orb-look', `translate(${dx * factor}px, ${dy * factor}px)`);
    });
    return () => {
      off();
      target.style.removeProperty('--orb-look');
    };
  }, [shell, followMouse, followRange, reduceMotion]);

  usePetDrag({ ...drag, canvasRef, wrapRef, targetRef });
  return (
    <div className="pet-canvas-wrap orb-canvas-wrap" ref={wrapRef}>
      <div ref={canvasRef} className="orb-target" style={{ width: size, height: size }}>
        <OrbArt key={clip} clip={clip} />
        {showHitArea && <div className="hit-debug hit-debug-hit hit-debug-circle" style={{ display: 'block', inset: size / 2 - radius }} data-size={Math.round(radius * 2)} />}
      </div>
    </div>
  );
}
