/**
 * photo-album 插件（take_photo 拍下的高清照片）：落盘 + photos 表（v34）、按会话列、删一张、删会话收尾、
 * 非 JPEG / 尺寸不对拒收、库里路径被改成跑出根目录时不认（防穿越）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { PHOTO_ID_PATTERN } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import * as photoAlbumPlugin from '../src/plugins/photo-album';
import { PhotoSaveError, createPhotoAlbumGateway } from '../src/plugins/photo-album';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
const contexts: Context[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function open(): Promise<{ ctx: Context; root: string }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-photo-album-'));
  dirs.push(root);
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(photoAlbumPlugin, { root });
  await ctx.start();
  contexts.push(ctx);
  return { ctx, root };
}

describe('photo-album', () => {
  it('存一张：文件按会话分目录、字节原样，行里有尺寸 / 字节数 / 会话号；列表新的在前、可按会话过滤', async () => {
    const { ctx, root } = await open();
    const first = ctx.photoAlbum.save({ jpeg: JPEG, width: 1920, height: 1080, sessionId: 'sess-1', createdAt: 1_000 });
    const second = ctx.photoAlbum.save({ jpeg: JPEG, width: 640, height: 480, createdAt: 2_000 });
    expect(first.id).toMatch(PHOTO_ID_PATTERN);
    expect(first).toMatchObject({ sessionId: 'sess-1', width: 1920, height: 1080, bytes: JPEG.length, mimeType: 'image/jpeg', createdAt: 1_000 });
    expect(second.sessionId).toBeUndefined();
    const file = ctx.photoAlbum.filePath(first.id)!;
    expect(path.dirname(file)).toBe(path.join(root, 'sess-1'));
    expect(fs.readFileSync(file).equals(JPEG)).toBe(true);
    expect(path.dirname(ctx.photoAlbum.filePath(second.id)!)).toBe(path.join(root, '_none'));
    expect(ctx.photoAlbum.list().map((photo) => photo.id)).toEqual([second.id, first.id]);
    expect(ctx.photoAlbum.list({ sessionId: 'sess-1' }).map((photo) => photo.id)).toEqual([first.id]);
    expect(ctx.photoAlbum.list({ limit: 1 })).toHaveLength(1);
    // 不留临时文件
    expect(fs.readdirSync(path.join(root, 'sess-1'))).toEqual([`${first.id}.jpg`]);
  });

  it('拒收：空数据 / 不是 JPEG / 尺寸不对；什么都不留', async () => {
    const { ctx, root } = await open();
    const reason = (fn: () => unknown): string | undefined => {
      try {
        fn();
      } catch (error) {
        return error instanceof PhotoSaveError ? error.reason : 'other';
      }
      return undefined;
    };
    expect(reason(() => ctx.photoAlbum.save({ jpeg: Buffer.alloc(0), width: 1, height: 1 }))).toBe('empty');
    expect(reason(() => ctx.photoAlbum.save({ jpeg: Buffer.from('\x89PNG\r\n'), width: 1, height: 1 }))).toBe('not_jpeg');
    expect(reason(() => ctx.photoAlbum.save({ jpeg: JPEG, width: 0, height: 10 }))).toBe('bad_size');
    expect(reason(() => ctx.photoAlbum.save({ jpeg: JPEG, width: 1.5, height: 10 }))).toBe('bad_size');
    expect(ctx.photoAlbum.list()).toEqual([]);
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('删一张：行和文件都没了；不存在 / 不合规的 id 回 false', async () => {
    const { ctx } = await open();
    const photo = ctx.photoAlbum.save({ jpeg: JPEG, width: 2, height: 2, sessionId: 's' });
    const file = ctx.photoAlbum.filePath(photo.id)!;
    expect(ctx.photoAlbum.remove(photo.id)).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
    expect(ctx.photoAlbum.get(photo.id)).toBeUndefined();
    expect(ctx.photoAlbum.remove(photo.id)).toBe(false);
    expect(ctx.photoAlbum.remove('../../etc/passwd')).toBe(false);
  });

  it('删会话收尾：只删这些会话的照片与空目录，别的会话不动', async () => {
    const { ctx, root } = await open();
    const a = ctx.photoAlbum.save({ jpeg: JPEG, width: 2, height: 2, sessionId: 'a' });
    const b = ctx.photoAlbum.save({ jpeg: JPEG, width: 2, height: 2, sessionId: 'b' });
    ctx.photoAlbum.forgetSessions(['a']);
    expect(ctx.photoAlbum.get(a.id)).toBeUndefined();
    expect(fs.existsSync(path.join(root, 'a'))).toBe(false);
    expect(ctx.photoAlbum.filePath(b.id)).toBeDefined();
  });

  it('库里的相对路径被改成跑出根目录：不认（不给路径、删除也不碰外面的文件）', async () => {
    const { ctx, root } = await open();
    const photo = ctx.photoAlbum.save({ jpeg: JPEG, width: 2, height: 2 });
    const outside = path.join(path.dirname(root), `outside-${path.basename(root)}.jpg`);
    fs.writeFileSync(outside, JPEG);
    dirs.push(outside);
    ctx.sqlite.db.prepare('UPDATE photos SET file = ? WHERE id = ?').run(path.relative(root, outside), photo.id);
    expect(ctx.photoAlbum.filePath(photo.id)).toBeUndefined();
    expect(ctx.photoAlbum.remove(photo.id)).toBe(true);
    expect(fs.existsSync(outside)).toBe(true);
  });

  it('网关：缺插件 = undefined；list / get / file / remove 透传', async () => {
    expect(createPhotoAlbumGateway(undefined)).toBeUndefined();
    const { ctx } = await open();
    const gateway = createPhotoAlbumGateway(ctx.photoAlbum)!;
    const photo = ctx.photoAlbum.save({ jpeg: JPEG, width: 2, height: 2 });
    expect(gateway.list().map((item) => item.id)).toEqual([photo.id]);
    expect(gateway.get(photo.id)?.id).toBe(photo.id);
    expect(gateway.file(photo.id)).toBe(ctx.photoAlbum.filePath(photo.id));
    expect(gateway.remove(photo.id)).toBe(true);
  });
});
