/**
 * 照片路由（前台 take_photo 拍下的高清照片；契约见 @cpmo/protocol photo.ts）：
 * - GET    /photos?sessionId=&limit=   列表（新的在前；带 sessionId 只列该会话）
 * - GET    /photos/:id                 单张信息
 * - GET    /photos/:id/image           图片（image/jpeg，原尺寸；内容不可变，长缓存）
 * - DELETE /photos/:id                 删除（行 + 文件）
 * id 先按 PHOTO_ID_PATTERN 校验（防路径穿越，文件路径由 core 从库里拼出）。photo-album 插件未装配回 503。
 */
import type { Response, Router } from 'express';
import { API_CODE, PHOTO_ID_PATTERN, PHOTO_LIST_MAX_LIMIT, fail, ok, type PhotoAlbumGateway, type PhotoListQuery } from '@cpmo/protocol';
import { HTTP_BAD_REQUEST, HTTP_NOT_FOUND, HTTP_SERVICE_UNAVAILABLE } from './constants';

export const MSG_PHOTOS_NOT_WIRED = 'photo album gateway not wired (start via core app)';

export function registerPhotoRoutes(router: Router, gateway?: PhotoAlbumGateway): void {
  const requireGateway = (res: Response): PhotoAlbumGateway | undefined => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_PHOTOS_NOT_WIRED, API_CODE.INTERNAL));
      return undefined;
    }
    return gateway;
  };
  const requireId = (id: string, res: Response): boolean => {
    if (PHOTO_ID_PATTERN.test(id)) return true;
    res.status(HTTP_BAD_REQUEST).json(fail(`invalid photo id: ${id.slice(0, 40)}`, API_CODE.BAD_REQUEST));
    return false;
  };
  const notFound = (res: Response, id: string): void => {
    res.status(HTTP_NOT_FOUND).json(fail(`photo not found: ${id}`, API_CODE.NOT_FOUND));
  };

  router.get('/photos', (req, res) => {
    const gw = requireGateway(res);
    if (!gw) return;
    const query: PhotoListQuery = {};
    if (typeof req.query.sessionId === 'string' && req.query.sessionId !== '') query.sessionId = req.query.sessionId;
    if (typeof req.query.limit === 'string' && req.query.limit !== '') {
      const limit = Number(req.query.limit);
      if (!Number.isInteger(limit) || limit <= 0 || limit > PHOTO_LIST_MAX_LIMIT) {
        res.status(HTTP_BAD_REQUEST).json(fail(`limit must be an integer in 1..${PHOTO_LIST_MAX_LIMIT}`, API_CODE.BAD_REQUEST));
        return;
      }
      query.limit = limit;
    }
    res.json(ok(gw.list(query)));
  });

  router.get('/photos/:id', (req, res) => {
    const gw = requireGateway(res);
    if (!gw || !requireId(req.params.id, res)) return;
    const photo = gw.get(req.params.id);
    if (photo === undefined) notFound(res, req.params.id);
    else res.json(ok(photo));
  });

  router.get('/photos/:id/image', (req, res) => {
    const gw = requireGateway(res);
    if (!gw || !requireId(req.params.id, res)) return;
    const file = gw.file(req.params.id);
    if (file === undefined) {
      notFound(res, req.params.id);
      return;
    }
    res.sendFile(file, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=31536000, immutable' } }, (error) => {
      if (error !== undefined && !res.headersSent) notFound(res, req.params.id);
    });
  });

  router.delete('/photos/:id', (req, res) => {
    const gw = requireGateway(res);
    if (!gw || !requireId(req.params.id, res)) return;
    if (!gw.remove(req.params.id)) notFound(res, req.params.id);
    else res.json(ok({ id: req.params.id }));
  });
}
