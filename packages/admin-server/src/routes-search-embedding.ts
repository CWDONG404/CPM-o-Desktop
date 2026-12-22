/**
 * 本机 Embedding 路由：
 * - GET    /search/embedding/status          provider / 模型安装 / 引擎状态
 * - POST   /search/embedding/models/:id/download   开始或续传下载
 * - DELETE /search/embedding/models/:id            删除模型
 * provider 等开关走 PUT /config/search。
 */
import type { Router } from 'express';
import { API_CODE, fail, ok, type SearchEmbeddingGateway } from '@cpmo/protocol';
import { HTTP_BAD_REQUEST, HTTP_SERVICE_UNAVAILABLE } from './constants';

const MSG_SEARCH_EMBEDDING_NOT_WIRED = '本机 Embedding 未接入（search 插件未装配）';

export function registerSearchEmbeddingRoutes(router: Router, gateway?: SearchEmbeddingGateway): void {
  const requireGateway = (res: import('express').Response): SearchEmbeddingGateway | undefined => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_SEARCH_EMBEDDING_NOT_WIRED, API_CODE.INTERNAL));
      return undefined;
    }
    return gateway;
  };
  const badRequest = (res: import('express').Response, error: unknown): void => {
    res.status(HTTP_BAD_REQUEST).json(fail(String(error instanceof Error ? error.message : error), API_CODE.BAD_REQUEST));
  };

  router.get('/search/embedding/status', (_req, res) => {
    const gw = requireGateway(res);
    if (!gw) return;
    res.json(ok(gw.status()));
  });

  router.post('/search/embedding/models/:id/download', (req, res) => {
    const gw = requireGateway(res);
    if (!gw) return;
    const force = (req.body as { force?: unknown } | undefined)?.force === true;
    try {
      res.json(ok(gw.downloadModel(req.params.id, { force })));
    } catch (error) {
      badRequest(res, error);
    }
  });

  router.delete('/search/embedding/models/:id', (req, res) => {
    const gw = requireGateway(res);
    if (!gw) return;
    gw
      .deleteModel(req.params.id)
      .then((status) => res.json(ok(status)))
      .catch((error: unknown) => badRequest(res, error));
  });
}
