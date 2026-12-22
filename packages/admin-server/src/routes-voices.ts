/**
 * 音色库路由（设置 › 音色、开始页「音色」；契约见 @cpmo/protocol voice.ts）：
 * - GET    /voices              列表（随包在前）
 * - POST   /voices/check        预检（body {audio=原文件字节 base64, filename?}）→ {durationSec, voicedSec, trimmedSec, sourceFormat}，不存
 * - POST   /voices              新增（body {name, source, audio=原文件字节 base64, filename?}；服务端转换 + 修剪）→ {voice, duplicate}
 * - PATCH  /voices/:id          改名（body {name}）
 * - DELETE /voices/:id          删除（随包 400；正在使用 409）
 * - GET    /voices/:id/audio    试听（audio/wav；sendFile 处理 Range）
 * 错误：core VoiceLibraryError.reason → HTTP 状态 + 中 / 英文案（Accept-Language 以 zh 开头出中文，其余英文，没带出中文）；
 * voice-library 插件未装配回 503。
 */
import type { Response, Router } from 'express';
import {
  API_CODE,
  VOICE_MAX_DURATION_SEC,
  VOICE_MIN_DURATION_SEC,
  VOICE_NAME_MAX,
  fail,
  isVoiceLibraryError,
  ok,
  voiceCheckRequestSchema,
  voiceCreateRequestSchema,
  voiceRenameRequestSchema,
  type VoiceErrorReason,
  type VoiceLibraryErrorShape,
  type VoiceLibraryGateway,
} from '@cpmo/protocol';
import { HTTP_BAD_REQUEST, HTTP_CONFLICT, HTTP_NOT_FOUND, HTTP_SERVICE_UNAVAILABLE } from './constants';
import { pickPrecheckLang } from './routes-health';

export const MSG_VOICES_NOT_WIRED = 'voice library gateway not wired (start via core app)';

const STATUS_OF: Record<VoiceErrorReason, number> = {
  invalid_audio: HTTP_BAD_REQUEST,
  unsupported_format: HTTP_BAD_REQUEST,
  too_short: HTTP_BAD_REQUEST,
  too_long: HTTP_BAD_REQUEST,
  silent: HTTP_BAD_REQUEST,
  too_large: HTTP_BAD_REQUEST,
  bad_name: HTTP_BAD_REQUEST,
  builtin: HTTP_BAD_REQUEST,
  not_found: HTTP_NOT_FOUND,
  in_use: HTTP_CONFLICT,
};

const CODE_OF = (status: number): number =>
  status === HTTP_NOT_FOUND ? API_CODE.NOT_FOUND : status === HTTP_CONFLICT ? API_CODE.CONFLICT : API_CODE.BAD_REQUEST;

/** 英文文案（中文直接用 core 的 message）。 */
function englishMessage(error: VoiceLibraryErrorShape): string {
  const detail = error.detail ?? {};
  switch (error.reason) {
    case 'invalid_audio':
      return 'This file could not be read. Make sure it is an audio file (mp3, m4a, wav, etc.).';
    case 'unsupported_format':
      return `This audio format${detail.format !== undefined ? ` (${detail.format})` : ''} can't be converted here. Try mp3, m4a or WAV instead.`;
    case 'too_short':
      return `This audio is only ${detail.durationSec ?? 0} s long. It needs at least ${VOICE_MIN_DURATION_SEC} s; 6–10 s works best.`;
    case 'too_long':
      return `This audio is ${detail.durationSec ?? 0} s long, over the ${VOICE_MAX_DURATION_SEC} s limit. A clean 6–10 s clip of speech is enough.`;
    case 'silent':
      return detail.voicedSec !== undefined && detail.voicedSec > 0
        ? `This audio is almost silent (only ${detail.voicedSec} s of sound). Check the microphone, or use audio with clear speech.`
        : 'This audio is almost silent. Check the microphone, or use audio with clear speech.';
    case 'too_large':
      return 'This audio is too large. A 6–10 s clip of speech is enough.';
    case 'bad_name':
      return `The name can't be empty or longer than ${VOICE_NAME_MAX} characters.`;
    case 'builtin':
      return "Built-in voices can't be renamed or deleted.";
    case 'not_found':
      return 'That voice is not in the voice library (it may have been deleted).';
    case 'in_use':
      return 'This voice is in use. Choose another voice before deleting it.';
  }
}

export function registerVoiceRoutes(router: Router, gateway?: VoiceLibraryGateway): void {
  const requireGateway = (res: Response): VoiceLibraryGateway | undefined => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_VOICES_NOT_WIRED, API_CODE.INTERNAL));
      return undefined;
    }
    return gateway;
  };
  const sendError = (res: Response, error: unknown, acceptLanguage: string | undefined): void => {
    if (isVoiceLibraryError(error)) {
      const status = STATUS_OF[error.reason] ?? HTTP_BAD_REQUEST;
      const message = pickPrecheckLang(acceptLanguage) === 'zh' ? error.message : englishMessage(error);
      res.status(status).json(fail(message, CODE_OF(status)));
      return;
    }
    res.status(500).json(fail(String(error instanceof Error ? error.message : error), API_CODE.INTERNAL));
  };
  const badBody = (res: Response, acceptLanguage: string | undefined, reason: VoiceErrorReason): void => {
    sendError(res, { name: 'VoiceLibraryError', reason, message: reason === 'bad_name' ? '名字不能为空，也不能超过 40 个字' : '没有收到音频数据：请重新导入或录一段' }, acceptLanguage);
  };

  router.get('/voices', (_req, res) => {
    const gw = requireGateway(res);
    if (!gw) return;
    res.json(ok(gw.list()));
  });

  router.post('/voices', (req, res) => {
    const gw = requireGateway(res);
    if (!gw) return;
    const lang = req.get('accept-language');
    const parsed = voiceCreateRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      const nameIssue = parsed.error.issues.some((issue) => issue.path[0] === 'name');
      badBody(res, lang, nameIssue ? 'bad_name' : 'invalid_audio');
      return;
    }
    gw.create(parsed.data)
      .then((result) => res.json(ok(result)))
      .catch((error: unknown) => sendError(res, error, lang));
  });

  router.post('/voices/check', (req, res) => {
    const gw = requireGateway(res);
    if (!gw) return;
    const lang = req.get('accept-language');
    const parsed = voiceCheckRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      badBody(res, lang, 'invalid_audio');
      return;
    }
    gw.check(parsed.data)
      .then((result) => res.json(ok(result)))
      .catch((error: unknown) => sendError(res, error, lang));
  });

  router.patch('/voices/:id', (req, res) => {
    const gw = requireGateway(res);
    if (!gw) return;
    const lang = req.get('accept-language');
    const parsed = voiceRenameRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      badBody(res, lang, 'bad_name');
      return;
    }
    try {
      res.json(ok(gw.rename(req.params.id, parsed.data.name)));
    } catch (error) {
      sendError(res, error, lang);
    }
  });

  router.delete('/voices/:id', (req, res) => {
    const gw = requireGateway(res);
    if (!gw) return;
    try {
      gw.remove(req.params.id);
      res.json(ok({ id: req.params.id }));
    } catch (error) {
      sendError(res, error, req.get('accept-language'));
    }
  });

  router.get('/voices/:id/audio', (req, res) => {
    const gw = requireGateway(res);
    if (!gw) return;
    const file = gw.audioFile(req.params.id);
    if (file === undefined) {
      sendError(res, { name: 'VoiceLibraryError', reason: 'not_found', message: '音色库里没有这个音色（可能已经删了）' }, req.get('accept-language'));
      return;
    }
    res.sendFile(file, { headers: { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-cache' } }, (error) => {
      if (error !== undefined && !res.headersSent) res.status(HTTP_NOT_FOUND).json(fail(`voice audio unreadable: ${req.params.id}`, API_CODE.NOT_FOUND));
    });
  });
}
