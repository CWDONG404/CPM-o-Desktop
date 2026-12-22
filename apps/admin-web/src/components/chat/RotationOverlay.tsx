/**
 * 对话页的「记忆延续」两件小部件（ChatPage 只挂、不写逻辑）：
 * - RotationBlockingSpin：活动流容器的局部遮罩（antd Spin 嵌套形态，不用 Modal——弹窗只给打断 / 确认）。
 *   blocking=true 只在两种时刻：正在切到新连接（cutting：「正在延续记忆…」；用户中途启用视频时说「正在切换到视频会话…」）、
 *   到强制阈值还在等压缩（「正在整理记忆，请稍候…」）。
 * - RotationGenerationChip：头部 Tag 区「第 N 段」（generation>1 才出；悬停说明更早的对话已整理成记忆带过来）。
 * 两者都从 store 的 rotation 最近一帧读，文案走 i18n（rotation 域）。
 */
import type { ReactNode } from 'react';
import { Spin, Tag } from 'antd';
import { useMessages } from '../../i18n/messages';
import { useInteractionSessionStore } from '../../store/interactionSession';
import { rotationIsMediaSwitch } from '../../store/rotation';

export function RotationBlockingSpin({ children }: { children: ReactNode }) {
  const words = useMessages().rotation.overlay;
  const rotation = useInteractionSessionStore((state) => state.rotation);
  const blocking = rotation !== null && rotation.blocking;
  const tip = rotation?.phase === 'cutting' ? (rotationIsMediaSwitch(rotation) ? words.cuttingToVideo : words.cutting) : words.forceWaiting;
  return (
    <Spin spinning={blocking} tip={blocking ? tip : undefined} wrapperClassName="cpm-rotation-spin">
      {children}
    </Spin>
  );
}

export function RotationGenerationChip() {
  const words = useMessages().rotation.header;
  const generation = useInteractionSessionStore((state) => state.rotation?.generation ?? 1);
  if (generation <= 1) return null;
  return (
    <Tag title={words.generationHint(generation)} style={{ marginInlineEnd: 0, borderRadius: 999, fontSize: 11 }}>
      {words.generation(generation)}
    </Tag>
  );
}
