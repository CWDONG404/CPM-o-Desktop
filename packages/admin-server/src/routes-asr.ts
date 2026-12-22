/**
 * 语音转写 API（设置 › 语音转写的本机模型卡片 / 就绪清单语音转写行的数据源：自动下载进度、失败原因、外部转写失败记账）：
 * - GET    /asr/status                 转写方式、本机模型（体积 / 是否齐备 / 下载进度）、本机引擎状态
 * - POST   /asr/models/:id/download    开始或续传下载，body `{"force":true}` = 重新下载（删掉已有文件再下）
 * - POST   /asr/models/:id/verify      校验盘上模型文件（体积 + SHA256，不下载不删除）
 * - DELETE /asr/models/:id             删除模型文件（在下载就先取消；正在用它的识别线程先退出）
 * 转写方式 / 模型选择等开关仍走配置中心（PUT /config/asr）。未知模型 → 400；core 未接 → 503。
 */
import type { Router } from 'express';
import { API_CODE, fail, ok, type AsrGateway } from '@cpmo/protocol';
import { HTTP_BAD_REQUEST, HTTP_SERVICE_UNAVAILABLE, MSG_ASR_NOT_WIRED } from './constants';

export function registerAsrRoutes(router: Router, gateway?: AsrGateway): void {
  const requireGateway = (res: import('express').Response): AsrGateway | undefined => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_ASR_NOT_WIRED, API_CODE.INTERNAL));
      return undefined;
    }
    return gateway;
  };
  const badRequest = (res: import('express').Response, error: unknown): void => {
    res.status(HTTP_BAD_REQUEST).json(fail(String(error instanceof Error ? error.message : error), API_CODE.BAD_REQUEST));
  };

  router.get('/asr/status', (_req, res) => {
    const asr = requireGateway(res);
    if (!asr) return;
    res.json(ok(asr.status()));
  });

  router.post('/asr/models/:id/download', (req, res) => {
    const asr = requireGateway(res);
    if (!asr) return;
    const force = (req.body as { force?: unknown } | undefined)?.force === true;
    try {
      res.json(ok(asr.downloadModel(req.params.id, { force })));
    } catch (error) {
      badRequest(res, error);
    }
  });

  router.post('/asr/models/:id/verify', (req, res) => {
    const asr = requireGateway(res);
    if (!asr) return;
    asr
      .verifyModel(req.params.id)
      .then((result) => res.json(ok(result)))
      .catch((error: unknown) => badRequest(res, error));
  });

  router.delete('/asr/models/:id', (req, res) => {
    const asr = requireGateway(res);
    if (!asr) return;
    asr
      .deleteModel(req.params.id)
      .then((status) => res.json(ok(status)))
      .catch((error: unknown) => badRequest(res, error));
  });
}
