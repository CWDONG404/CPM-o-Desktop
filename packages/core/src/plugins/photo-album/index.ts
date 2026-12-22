/**
 * photo-album 插件 —— 前台 take_photo 拍下的高清照片（契约见 @cpmo/protocol photo.ts）。
 *
 * - 文件：<数据根>/photos/<会话号或 _none>/<id>.jpg，原样存浏览器发来的 JPEG（摄像头原始分辨率；不是送给模型的压缩帧）；
 *   元数据在 photos 表（v34）。id = ph_ + 16 位随机十六进制，路由先按 PHOTO_ID_PATTERN 校验，文件路径一律由库里的相对路径
 *   拼出、再核对仍在 photos 根之内（防穿越）。
 * - 写入：interaction-bridge 收到 client.photo.result{status:'taken'} 后调 save()；先写临时文件再改名（拍到一半崩了不留半张图），
 *   落盘成功才插行。只认 JPEG（SOI 标记 FF D8 FF），宽高取浏览器报的值（画布原尺寸）。
 * - 删除：单张 remove()；删会话时 forgetSessions()（interaction-bridge forgetDeletedSessions 旁路调用）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Context } from 'cordis';
import {
  PHOTO_ID_PATTERN,
  PHOTO_LIST_DEFAULT_LIMIT,
  PHOTO_LIST_MAX_LIMIT,
  type PhotoAlbumGateway,
  type PhotoInfo,
  type PhotoListQuery,
} from '@cpmo/protocol';
import { PHOTOS_ROOT } from '../../constants';

declare module 'cordis' {
  interface Context {
    photoAlbum: PhotoAlbum;
  }
}

/** 没有会话号时的目录名（会话号不会以下划线开头）。 */
const NO_SESSION_DIR = '_none';

interface PhotoRow {
  id: string;
  session_id: string | null;
  file: string;
  width: number;
  height: number;
  bytes: number;
  mime_type: string;
  created_at: number;
}

export interface PhotoAlbumOptions {
  /** 照片目录（缺省 <数据根>/photos；测试指到临时目录）。 */
  root?: string;
}

export interface SavePhotoInput {
  /** JPEG 字节。 */
  jpeg: Buffer;
  width: number;
  height: number;
  sessionId?: string;
  /** 拍摄时刻（缺省现在）。 */
  createdAt?: number;
}

export type PhotoSaveFailure = 'not_jpeg' | 'empty' | 'bad_size' | 'write_failed';

export class PhotoSaveError extends Error {
  constructor(
    readonly reason: PhotoSaveFailure,
    message: string,
  ) {
    super(message);
    this.name = 'PhotoSaveError';
  }
}

/** JPEG 文件头（SOI + 下一个标记的 FF）。 */
function looksLikeJpeg(bytes: Buffer): boolean {
  return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

/** 会话号 → 目录名：只留文件名安全的字符（会话号本身是 uuid / 带前缀的短号，这里只是兜底）。 */
function sessionDirName(sessionId: string | undefined): string {
  if (sessionId === undefined || sessionId === '') return NO_SESSION_DIR;
  const safe = sessionId.replace(/[^0-9A-Za-z_-]/g, '_').slice(0, 120);
  return safe === '' || safe.startsWith('_') ? `s${safe}` : safe;
}

function toInfo(row: PhotoRow): PhotoInfo {
  return {
    id: row.id,
    ...(row.session_id !== null ? { sessionId: row.session_id } : {}),
    width: row.width,
    height: row.height,
    bytes: row.bytes,
    mimeType: 'image/jpeg',
    createdAt: row.created_at,
  };
}

export class PhotoAlbum {
  readonly root: string;

  constructor(
    private readonly ctx: Context,
    options: PhotoAlbumOptions = {},
  ) {
    this.root = path.resolve(options.root ?? PHOTOS_ROOT);
  }

  private row(id: string): PhotoRow | undefined {
    if (!PHOTO_ID_PATTERN.test(id)) return undefined;
    return this.ctx.sqlite.db.prepare('SELECT * FROM photos WHERE id = ?').get(id) as PhotoRow | undefined;
  }

  /** 库里相对路径 → 绝对路径；跑出 photos 根的（被改过的行）一律不认。 */
  private absolute(file: string): string | undefined {
    const full = path.resolve(this.root, file);
    return full.startsWith(this.root + path.sep) ? full : undefined;
  }

  /** 存一张（先写临时文件再改名，落盘成功才插行）。 */
  save(input: SavePhotoInput): PhotoInfo {
    if (input.jpeg.length === 0) throw new PhotoSaveError('empty', '没有收到照片数据');
    if (!looksLikeJpeg(input.jpeg)) throw new PhotoSaveError('not_jpeg', '照片不是 JPEG');
    if (!Number.isInteger(input.width) || !Number.isInteger(input.height) || input.width <= 0 || input.height <= 0) {
      throw new PhotoSaveError('bad_size', '照片尺寸不对');
    }
    const id = `ph_${crypto.randomBytes(8).toString('hex')}`;
    const file = path.join(sessionDirName(input.sessionId), `${id}.jpg`);
    const full = path.join(this.root, file);
    const createdAt = input.createdAt ?? Date.now();
    try {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      const temp = `${full}.part`;
      fs.writeFileSync(temp, input.jpeg);
      fs.renameSync(temp, full);
    } catch (error) {
      throw new PhotoSaveError('write_failed', `照片写盘失败：${String(error).slice(0, 200)}`);
    }
    const row: PhotoRow = {
      id,
      session_id: input.sessionId !== undefined && input.sessionId !== '' ? input.sessionId : null,
      file,
      width: input.width,
      height: input.height,
      bytes: input.jpeg.length,
      mime_type: 'image/jpeg',
      created_at: createdAt,
    };
    try {
      this.ctx.sqlite.db
        .prepare(
          `INSERT INTO photos (id, session_id, file, width, height, bytes, mime_type, created_at)
           VALUES (@id, @session_id, @file, @width, @height, @bytes, @mime_type, @created_at)`,
        )
        .run(row);
    } catch (error) {
      fs.rmSync(full, { force: true });
      throw new PhotoSaveError('write_failed', `照片入库失败：${String(error).slice(0, 200)}`);
    }
    return toInfo(row);
  }

  /** 列表（新的在前）；带 sessionId 只列该会话的。 */
  list(query: PhotoListQuery = {}): PhotoInfo[] {
    const limit = Math.max(1, Math.min(PHOTO_LIST_MAX_LIMIT, Math.floor(query.limit ?? PHOTO_LIST_DEFAULT_LIMIT)));
    const db = this.ctx.sqlite.db;
    const rows =
      query.sessionId !== undefined
        ? (db.prepare('SELECT * FROM photos WHERE session_id = ? ORDER BY created_at DESC, id LIMIT ?').all(query.sessionId, limit) as PhotoRow[])
        : (db.prepare('SELECT * FROM photos ORDER BY created_at DESC, id LIMIT ?').all(limit) as PhotoRow[]);
    return rows.map(toInfo);
  }

  get(id: string): PhotoInfo | undefined {
    const row = this.row(id);
    return row !== undefined ? toInfo(row) : undefined;
  }

  /** 图片文件的绝对路径（行在、文件也在才给）。 */
  filePath(id: string): string | undefined {
    const row = this.row(id);
    if (row === undefined) return undefined;
    const full = this.absolute(row.file);
    return full !== undefined && fs.existsSync(full) ? full : undefined;
  }

  remove(id: string): boolean {
    const row = this.row(id);
    if (row === undefined) return false;
    this.ctx.sqlite.db.prepare('DELETE FROM photos WHERE id = ?').run(id);
    const full = this.absolute(row.file);
    if (full !== undefined) fs.rmSync(full, { force: true });
    return true;
  }

  /** 删会话的收尾：这些会话的照片（行 + 文件 + 空目录）。 */
  forgetSessions(sessionIds: readonly string[]): void {
    if (sessionIds.length === 0) return;
    const db = this.ctx.sqlite.db;
    const select = db.prepare('SELECT * FROM photos WHERE session_id = ?');
    const remove = db.prepare('DELETE FROM photos WHERE session_id = ?');
    for (const sessionId of sessionIds) {
      const rows = select.all(sessionId) as PhotoRow[];
      remove.run(sessionId);
      for (const row of rows) {
        const full = this.absolute(row.file);
        if (full !== undefined) fs.rmSync(full, { force: true });
      }
      const dir = this.absolute(path.join(sessionDirName(sessionId), '.keep'));
      if (dir !== undefined) {
        try {
          fs.rmdirSync(path.dirname(dir));
        } catch {
          // 目录不空 / 不存在：不管
        }
      }
    }
  }
}

/** admin-server /photos 路由网关。 */
export function createPhotoAlbumGateway(album: PhotoAlbum | undefined): PhotoAlbumGateway | undefined {
  if (album === undefined) return undefined;
  return {
    list: (query) => album.list(query),
    get: (id) => album.get(id),
    file: (id) => album.filePath(id),
    remove: (id) => album.remove(id),
  };
}

export const name = 'photo-album';
export const inject = ['sqlite'];

export function apply(ctx: Context, options: PhotoAlbumOptions = {}): void {
  ctx.provide('photoAlbum', new PhotoAlbum(ctx, options));
}
