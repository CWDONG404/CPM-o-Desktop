/**
 * notes 插件 —— 存档/笔记中心（文档存档、知识沉淀，入搜索索引）。
 *
 * 实现走 memory_l2（kind='note'），FTS5 触发器自动入索引，大搜可直接命中。
 */
import { Context } from 'cordis';
import type { MemoryL2Item } from '../memory';

declare module 'cordis' {
  interface Context {
    notes: NotesCenter;
  }
}

const NOTE_KIND = 'note';

export class NotesCenter {
  constructor(private readonly ctx: Context) {}

  archive(title: string, body: string, taskId?: string, namespace?: string): MemoryL2Item {
    return this.ctx.memory.l2Append({
      kind: NOTE_KIND,
      title,
      body,
      ...(taskId !== undefined ? { taskId } : {}),
      ...(namespace !== undefined ? { namespace } : {}),
    });
  }

  list(limit = 50): Array<{ id: string; title: string; createdAt: number }> {
    const rows = this.ctx.sqlite.db
      .prepare('SELECT id, title, created_at FROM memory_l2 WHERE kind = ? ORDER BY created_at DESC LIMIT ?')
      .all(NOTE_KIND, limit) as Array<{ id: string; title: string; created_at: number }>;
    return rows.map((row) => ({ id: row.id, title: row.title, createdAt: row.created_at }));
  }
}

export const name = 'notes';
export const inject = ['sqlite', 'memory'];

export function apply(ctx: Context): void {
  ctx.provide('notes', new NotesCenter(ctx));
}
