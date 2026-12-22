/**
 * 会话切换与记忆延续的读取 / 触发层（组件禁止直接 fetch）：
 * - getRotationStatus(id)：当前切换状态快照（阶段 / 代次 / 占用率 / 本代时长）；`id` 传 CURRENT_SESSION 表示当前活跃会话；
 *   服务端没有该会话的状态时 data 为 null；
 * - listRotations(id)：该会话的切换记录（每次切换一行：记忆全文 / 最近原文 / 后台任务段 / 耗时 / 模型）；
 * - triggerRotation(id)：手动触发一次压缩并切换；未被接受不抛错（accepted=false + reason，由调用方提示原因）。
 * 插件未装载时服务端回 503 → ApiError（调用方按「功能未就绪」提示）。
 */
import type { RotationStatusView, RotationTriggerResult, SessionRotationRecord } from '@cpmo/protocol';
import { apiGet, apiPost } from './http';

export type { RotationStatusView, RotationTriggerResult, SessionRotationRecord };

/** `/sessions/:id/rotation*` 里表示「当前活跃会话」的特殊 id（admin-server SESSION_ROTATION_CURRENT_ID）。 */
export const CURRENT_SESSION = 'current';

export const getRotationStatus = (id: string = CURRENT_SESSION): Promise<RotationStatusView | null> =>
  apiGet(`/sessions/${encodeURIComponent(id)}/rotation`);

export const listRotations = (id: string): Promise<SessionRotationRecord[]> =>
  apiGet(`/sessions/${encodeURIComponent(id)}/rotations`);

export const triggerRotation = (id: string = CURRENT_SESSION): Promise<RotationTriggerResult> =>
  apiPost(`/sessions/${encodeURIComponent(id)}/rotation/trigger`);
