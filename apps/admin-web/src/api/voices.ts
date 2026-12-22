/**
 * 音色库接口（admin-server /api/v1/voices，契约见 @cpmo/protocol voice.ts；ApiResponse 壳，错误 msg 已按 Accept-Language 本地化）。
 * id 里随包音色带冒号（builtin:…），路径段一律 encodeURIComponent。
 * audio 一律是原文件整体字节的 base64（导入 = 用户选的文件原样；录一段 = 采集的 16k PCM16 拼成的 WAV），filename 只当格式提示；
 * 解码转换、首尾静音修剪、时长 / 有声校验全在服务端，不合格回 400（msg 是现成的人话，原样展示）。
 */
import type { VoiceCheckRequest, VoiceCheckResult, VoiceCreateRequest, VoiceCreateResult, VoiceInfo } from '@cpmo/protocol';
import { apiDelete, apiGet, apiPatch, apiPost } from './http';

const voicePath = (id: string): string => `/voices/${encodeURIComponent(id)}`;

/** 音色列表（随包在前，其余按创建时间新→旧）。 */
export const fetchVoices = (): Promise<VoiceInfo[]> => apiGet('/voices');

/** 预检：同样转换 + 修剪 + 校验，但不存（导入 / 录音「先试听再保存」）。 */
export const checkVoice = (request: VoiceCheckRequest): Promise<VoiceCheckResult> => apiPost('/voices/check', request);

/** 新增；同一段声音已在库里时 duplicate=true、回已有那条。 */
export const createVoice = (request: VoiceCreateRequest): Promise<VoiceCreateResult> => apiPost('/voices', request);

export const renameVoice = (id: string, name: string): Promise<VoiceInfo> => apiPatch(voicePath(id), { name });

/** 删除；正在使用的（= o5-adapter.voice）服务端回 409。 */
export const deleteVoice = (id: string): Promise<{ id: string }> => apiDelete(voicePath(id));

/** 试听地址（audio/wav，直接给 <audio src>）。 */
export const voiceAudioUrl = (id: string): string => `/api/v1${voicePath(id)}/audio`;
