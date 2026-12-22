/**
 * 选文件夹：优先系统原生对话框（POST /coding/pick-folder，由本机 admin-server 弹，像 Codex / DeepSeek Harness 那样）；
 * 平台没有原生对话框（或不是本机访问）时回 unavailable，由调用方退回页面里的目录浏览（FolderPicker）。
 */
import { pickNativeFolder } from '../../api/coding';
import { ApiError } from '../../api/http';

export type FolderChoice = { kind: 'picked'; path: string } | { kind: 'cancelled' } | { kind: 'busy' } | { kind: 'unavailable' };

export async function chooseFolder(prompt: string, startDir?: string): Promise<FolderChoice> {
  try {
    const result = await pickNativeFolder({ prompt, ...(startDir !== undefined && startDir !== '' ? { startDir } : {}) });
    if (result.path !== undefined && result.path !== '') return { kind: 'picked', path: result.path };
    return { kind: 'cancelled' };
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) return { kind: 'busy' };
    return { kind: 'unavailable' };
  }
}
