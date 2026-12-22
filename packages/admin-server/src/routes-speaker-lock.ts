/**
 * 声纹锁路由（设置 › 权限与安全 › 声纹锁 的模型卡 + 账号声纹录入）：
 * - GET    /speaker-lock/status          模式 / 实际是否生效 / 默认模型（元信息 + 盘上状态 + 下载进度）/ 引擎状态 / 账号声纹
 * - POST   /speaker-lock/model/download  开始或续传下载默认模型（幂等；body.force=true 先删再下）
 * - DELETE /speaker-lock/model           删除自动目录下的模型
 * - POST   /speaker-lock/voiceprint      录入账号级声纹：body { pcm16: base64(s16le 16kHz mono), durationSec: number }
 * - DELETE /speaker-lock/voiceprint      清除账号级声纹
 * 自定义模型目录时下载 / 删除回 400 + 中文原因（文件由用户自己管）；录入在模型未就绪 / 音频太短 / 提取失败时回 400 + 原因；
 * speaker-lock 插件未装配回 503。工作模式等开关走 PUT /config/speakerLock。
 */
import type { Response, Router } from 'express';
import { API_CODE, fail, ok, type SpeakerLockGateway } from '@cpmo/protocol';
import { HTTP_BAD_REQUEST, HTTP_SERVICE_UNAVAILABLE } from './constants';

export const MSG_SPEAKER_LOCK_NOT_WIRED = '声纹锁未接入（speaker-lock 插件未装配）';

export function registerSpeakerLockRoutes(router: Router, gateway?: SpeakerLockGateway): void {
  const requireGateway = (res: Response): SpeakerLockGateway | undefined => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_SPEAKER_LOCK_NOT_WIRED, API_CODE.INTERNAL));
      return undefined;
    }
    return gateway;
  };
  const badRequest = (res: Response, error: unknown): void => {
    res.status(HTTP_BAD_REQUEST).json(fail(String(error instanceof Error ? error.message : error), API_CODE.BAD_REQUEST));
  };

  router.get('/speaker-lock/status', (_req, res) => {
    const gw = requireGateway(res);
    if (!gw) return;
    res.json(ok(gw.status()));
  });

  router.post('/speaker-lock/model/download', (req, res) => {
    const gw = requireGateway(res);
    if (!gw) return;
    const force = (req.body as { force?: unknown } | undefined)?.force === true;
    try {
      res.json(ok(gw.downloadModel({ force })));
    } catch (error) {
      badRequest(res, error);
    }
  });

  router.delete('/speaker-lock/model', (_req, res) => {
    const gw = requireGateway(res);
    if (!gw) return;
    gw
      .deleteModel()
      .then((status) => res.json(ok(status)))
      .catch((error: unknown) => badRequest(res, error));
  });

  router.post('/speaker-lock/voiceprint', (req, res) => {
    const gw = requireGateway(res);
    if (!gw) return;
    const body = req.body as { pcm16?: unknown; durationSec?: unknown } | undefined;
    const pcm16b64 = typeof body?.pcm16 === 'string' ? body.pcm16 : '';
    const durationSec = typeof body?.durationSec === 'number' ? body.durationSec : NaN;
    if (pcm16b64 === '' || !Number.isFinite(durationSec)) {
      badRequest(res, new Error('缺少录音数据：需要 { pcm16: base64, durationSec: number }'));
      return;
    }
    let pcm16: Buffer;
    try {
      pcm16 = Buffer.from(pcm16b64, 'base64');
    } catch (error) {
      badRequest(res, error);
      return;
    }
    gw
      .enrollVoiceprint(pcm16, durationSec)
      .then((status) => res.json(ok(status)))
      .catch((error: unknown) => badRequest(res, error));
  });

  router.delete('/speaker-lock/voiceprint', (_req, res) => {
    const gw = requireGateway(res);
    if (!gw) return;
    try {
      res.json(ok(gw.clearVoiceprint()));
    } catch (error) {
      badRequest(res, error);
    }
  });
}
