/**
 * todo 插件 —— Todo List 中心（任务增删改查/状态跟踪，SQLite 表）。
 */
import { randomUUID } from 'node:crypto';
import { Context } from 'cordis';
import { z } from 'zod';
import { AdminValidationError, toAdminValidationError, type TodoGateway } from '@cpmo/protocol';

declare module 'cordis' {
  interface Context {
    todo: TodoCenter;
  }
}

export const todoStatusSchema = z.enum(['open', 'doing', 'done', 'cancelled']);
export type TodoStatus = z.infer<typeof todoStatusSchema>;

/** 管理面写入契约（zod 即协议）。 */
export const todoCreateSchema = z.object({
  title: z.string().min(1),
  detail: z.string().default(''),
});
export const todoUpdateSchema = z
  .object({
    title: z.string().min(1).optional(),
    detail: z.string().optional(),
    status: todoStatusSchema.optional(),
  })
  .refine((value) => value.title !== undefined || value.detail !== undefined || value.status !== undefined, {
    message: 'title / detail / status 至少提供一项',
  });

export interface TodoItem {
  id: string;
  title: string;
  detail: string;
  status: TodoStatus;
  createdAt: number;
  updatedAt: number;
}

interface TodoRow {
  id: string;
  title: string;
  detail: string;
  status: TodoStatus;
  created_at: number;
  updated_at: number;
}

function toItem(row: TodoRow): TodoItem {
  return {
    id: row.id,
    title: row.title,
    detail: row.detail,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class TodoCenter {
  constructor(private readonly ctx: Context) {}

  create(title: string, detail = ''): TodoItem {
    const now = Date.now();
    const item: TodoItem = {
      id: `todo_${randomUUID().slice(0, 8)}`,
      title,
      detail,
      status: 'open',
      createdAt: now,
      updatedAt: now,
    };
    this.ctx.sqlite.db
      .prepare('INSERT INTO todos (id, title, detail, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(item.id, item.title, item.detail, item.status, item.createdAt, item.updatedAt);
    return item;
  }

  setStatus(id: string, status: TodoStatus): boolean {
    const result = this.ctx.sqlite.db
      .prepare('UPDATE todos SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, Date.now(), id);
    return result.changes > 0;
  }

  get(id: string): TodoItem | undefined {
    const row = this.ctx.sqlite.db.prepare('SELECT * FROM todos WHERE id = ?').get(id) as TodoRow | undefined;
    return row ? toItem(row) : undefined;
  }

  /** 局部更新 title/detail/status（不存在回 undefined）。 */
  update(id: string, patch: { title?: string; detail?: string; status?: TodoStatus }): TodoItem | undefined {
    const existing = this.get(id);
    if (!existing) return undefined;
    this.ctx.sqlite.db
      .prepare('UPDATE todos SET title = ?, detail = ?, status = ?, updated_at = ? WHERE id = ?')
      .run(patch.title ?? existing.title, patch.detail ?? existing.detail, patch.status ?? existing.status, Date.now(), id);
    return this.get(id);
  }

  remove(id: string): boolean {
    return this.ctx.sqlite.db.prepare('DELETE FROM todos WHERE id = ?').run(id).changes > 0;
  }

  list(status?: TodoStatus): TodoItem[] {
    const rows = (
      status
        ? this.ctx.sqlite.db.prepare('SELECT * FROM todos WHERE status = ? ORDER BY updated_at DESC').all(status)
        : this.ctx.sqlite.db.prepare('SELECT * FROM todos ORDER BY updated_at DESC').all()
    ) as TodoRow[];
    return rows.map(toItem);
  }
}

// ─── 管理面写网关（admin-server 注入；zod 校验在此） ─────────

/** todo 写网关：POST/PUT/DELETE /api/v1/todos 的实现面。 */
export function createTodoGateway(center: TodoCenter): TodoGateway {
  return {
    list: (status) => {
      if (status === undefined) return center.list();
      const parsed = todoStatusSchema.safeParse(status);
      if (!parsed.success) {
        throw new AdminValidationError(`todo status 非法：${status}（可选 ${todoStatusSchema.options.join('/')}）`);
      }
      return center.list(parsed.data);
    },
    create: (input) => {
      const parsed = todoCreateSchema.safeParse(input);
      if (!parsed.success) throw toAdminValidationError(parsed.error, 'todo 校验失败');
      return center.create(parsed.data.title, parsed.data.detail);
    },
    update: (id, input) => {
      const parsed = todoUpdateSchema.safeParse(input);
      if (!parsed.success) throw toAdminValidationError(parsed.error, 'todo 校验失败');
      return center.update(id, parsed.data);
    },
    remove: (id) => center.remove(id),
  };
}

export const name = 'todo';
export const inject = ['sqlite'];

export function apply(ctx: Context): void {
  ctx.provide('todo', new TodoCenter(ctx));
}
