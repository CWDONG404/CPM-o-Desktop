/**
 * 照片查询（前台 take_photo 拍下的照片；接口 api/photos.ts）：
 * - 对话页 / 回放页：useSessionPhotos(会话号) —— 会话号没到（连接中 / 无会话）不发请求，活动流里就没有照片条目；
 * - 成果页：useAllPhotos() —— 全部照片（服务端新的在前）。
 * 刷新不轮询：拍好时持有窗口收到 photo.taken 即失效 PHOTOS_QUERY_KEY 前缀（store/interactionSession），两处一起刷新；
 * 删除走 useDeletePhoto，成功后同样失效整个前缀。
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PhotoInfo } from '@cpmo/protocol';
import { PHOTOS_QUERY_KEY, deletePhoto, fetchPhotos, photosQueryKey } from '../api/photos';

const NO_PHOTOS: readonly PhotoInfo[] = [];

/** 本会话的照片（新的在前）；sessionId 缺省时不请求、返回空列表（引用稳定，不让活动流白算）。 */
export function useSessionPhotos(sessionId: string | undefined): readonly PhotoInfo[] {
  const query = useQuery({
    queryKey: photosQueryKey(sessionId ?? ''),
    queryFn: () => fetchPhotos(sessionId !== undefined ? { sessionId } : {}),
    enabled: sessionId !== undefined && sessionId !== '',
    retry: false,
    // 照片只增删、不改：失效驱动刷新，挂载 / 回到窗口不必每次重取
    staleTime: 60_000,
  });
  return sessionId !== undefined && sessionId !== '' ? (query.data ?? NO_PHOTOS) : NO_PHOTOS;
}

/** 全部照片（成果页）。 */
export function useAllPhotos() {
  return useQuery({ queryKey: photosQueryKey(), queryFn: () => fetchPhotos(), retry: false, staleTime: 30_000 });
}

/** 删一张照片；成功后刷新全部照片查询（对话流 / 成果页）。 */
export function useDeletePhoto() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => deletePhoto(id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: PHOTOS_QUERY_KEY }),
  });
}
