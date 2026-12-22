/**
 * 照片接口（admin-server /api/v1/photos，契约见 @cpmo/protocol photo.ts；ApiResponse 壳）。
 * 照片由前台 take_photo 拍下：浏览器从摄像头原始画面抓高清一帧经交互 WS 交给服务端存盘，这里只读 / 删。
 * - 对话页：按会话号取（内联在对话流里）；成果页：取全部（新的在前）。
 * - 拍好后服务端发 photo.taken（interactionSession 收到即失效 PHOTOS_QUERY_KEY 前缀，两处一起刷新）。
 */
import type { PhotoInfo } from '@cpmo/protocol';
import { apiDelete, apiGet, apiGetBlob } from './http';

/** react-query 键前缀：['photos'] 失效即刷新全部照片查询（按会话 / 全部）。 */
export const PHOTOS_QUERY_KEY = ['photos'] as const;

export const photosQueryKey = (sessionId?: string): readonly unknown[] =>
  sessionId !== undefined ? [...PHOTOS_QUERY_KEY, 'session', sessionId] : [...PHOTOS_QUERY_KEY, 'all'];

const photoPath = (id: string): string => `/photos/${encodeURIComponent(id)}`;

/** 照片列表（新的在前）；带 sessionId 只取该会话的。 */
export const fetchPhotos = (query: { sessionId?: string; limit?: number } = {}): Promise<PhotoInfo[]> => {
  const params = new URLSearchParams();
  if (query.sessionId !== undefined) params.set('sessionId', query.sessionId);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  const qs = params.toString();
  return apiGet(`/photos${qs !== '' ? `?${qs}` : ''}`);
};

/** 删掉一张（行 + 文件）。 */
export const deletePhoto = (id: string): Promise<{ id: string }> => apiDelete(photoPath(id));

/** 图片地址（image/jpeg，原尺寸；直接给 <img src>）。内容不可变，浏览器可长期缓存。 */
export const photoImageUrl = (id: string): string => `/api/v1${photoPath(id)}/image`;

/** 原图字节（桌面版「保存」要先取回来再交给后端写进「下载」）。 */
export const fetchPhotoBlob = (id: string): Promise<Blob> => apiGetBlob(`${photoPath(id)}/image`);

/** 保存到本机时的文件名：cpmo-photo-YYYYMMDD-HHMMSS.jpg（本地时间）。 */
export function photoFileName(photo: Pick<PhotoInfo, 'createdAt'>): string {
  const date = new Date(photo.createdAt);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `cpmo-photo-${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}.jpg`;
}
