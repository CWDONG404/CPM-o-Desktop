/**
 * 照片（前台 take_photo 拍下的高清照片；core plugins/photo-album 落盘 + photos 表，admin-server /photos 路由）。
 *
 * - 文件：<数据根>/photos/<sessionId 或 _none>/<id>.jpg，原样存浏览器发来的 JPEG（摄像头原始分辨率，不是喂模型的压缩帧）；
 * - 对话流：拍好后服务端给持有窗口发 photo.taken（interaction.ts），对话页据会话号 GET /photos?sessionId= 内联展示；
 * - 成果页：GET /photos 全部照片（新的在前），图片走 GET /photos/:id/image。
 */
import { z } from 'zod';

/** 照片 id：ph_ + 16 位小写十六进制（随机）。路由先按它校验，防路径穿越。 */
export const PHOTO_ID_PATTERN = /^ph_[0-9a-f]{16}$/;

/** 列表默认 / 最多返回多少张（新的在前）。 */
export const PHOTO_LIST_DEFAULT_LIMIT = 100;
export const PHOTO_LIST_MAX_LIMIT = 500;

export const photoInfoSchema = z.object({
  id: z.string().regex(PHOTO_ID_PATTERN),
  /** 拍照时所在的 core 会话号（不在会话里拍的没有）。 */
  sessionId: z.string().min(1).optional(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  /** JPEG 字节数。 */
  bytes: z.number().int().positive(),
  mimeType: z.literal('image/jpeg'),
  createdAt: z.number().int().nonnegative(),
});
export type PhotoInfo = z.infer<typeof photoInfoSchema>;

export interface PhotoListQuery {
  sessionId?: string;
  limit?: number;
}

/** core → admin-server 的照片网关（createPhotoAlbumGateway）。 */
export interface PhotoAlbumGateway {
  list(query?: PhotoListQuery): PhotoInfo[];
  get(id: string): PhotoInfo | undefined;
  /** 图片文件的本机绝对路径（没有这张 = undefined）。 */
  file(id: string): string | undefined;
  /** 删掉一张（行 + 文件）；没有这张 = false。 */
  remove(id: string): boolean;
}
