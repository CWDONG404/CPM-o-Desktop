/**
 * 任务模型消息里的多模态素材（图片 / 音频）：工具结果（view_memory_media）把素材挂在 LlmMessage.images / audio 上，
 * 两个客户端在发请求前各自转成协议格式。
 *
 * - 保留窗口：对话历史每轮都会整段重发，素材只保留最近的若干份（图片 MAX_RETAINED_IMAGES、音频 MAX_RETAINED_AUDIO），
 *   更早的去掉素材、在文字里注明已省略（模型需要时可再调一次工具）；
 * - OpenAI 兼容：tool 消息只能放文字，素材放到这一串 tool 消息之后补的一条 user 消息里（image_url data URL / input_audio）；
 *   没有素材的消息原样发出，请求体与旧版一致；
 * - Anthropic：tool_result 的 content 直接带 image 块；音频不支持，换成文字说明。
 */
import type { LlmMessage } from './index';

export interface LlmImage {
  mime: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';
  base64: string;
}

export interface LlmAudio {
  format: 'wav' | 'mp3';
  base64: string;
}

export const MAX_RETAINED_IMAGES = 6;
export const MAX_RETAINED_AUDIO = 2;

const OMITTED_NOTE = '（这条结果附带的素材已从上下文省略；需要再看时重新调用 view_memory_media）';

/** 只留最近的素材：从新到旧数，超出份额的消息去掉素材并加一句说明。没有超出时原数组原样返回。 */
export function retainRecentMedia(messages: LlmMessage[], maxImages = MAX_RETAINED_IMAGES, maxAudio = MAX_RETAINED_AUDIO): LlmMessage[] {
  let images = 0;
  let audio = 0;
  let changed = false;
  const out = [...messages];
  for (let i = out.length - 1; i >= 0; i--) {
    const message = out[i]!;
    const imageCount = message.images?.length ?? 0;
    const audioCount = message.audio?.length ?? 0;
    if (imageCount === 0 && audioCount === 0) continue;
    const keepImages = images + imageCount <= maxImages;
    const keepAudio = audio + audioCount <= maxAudio;
    if (keepImages) images += imageCount;
    if (keepAudio) audio += audioCount;
    if (keepImages && keepAudio) continue;
    const { images: droppedImages, audio: droppedAudio, ...rest } = message;
    void droppedImages;
    void droppedAudio;
    out[i] = {
      ...rest,
      ...(keepImages && imageCount > 0 ? { images: message.images } : {}),
      ...(keepAudio && audioCount > 0 ? { audio: message.audio } : {}),
      content: `${message.content}\n${OMITTED_NOTE}`,
    };
    changed = true;
  }
  return changed ? out : messages;
}

function hasMedia(message: LlmMessage): boolean {
  return (message.images?.length ?? 0) > 0 || (message.audio?.length ?? 0) > 0;
}

function stripMedia(message: LlmMessage): Omit<LlmMessage, 'images' | 'audio'> {
  if (!('images' in message) && !('audio' in message)) return message;
  const { images, audio, ...rest } = message;
  void images;
  void audio;
  return rest;
}

function openAiMediaParts(message: LlmMessage): Array<Record<string, unknown>> {
  return [
    ...(message.images ?? []).map((image) => ({ type: 'image_url', image_url: { url: `data:${image.mime};base64,${image.base64}` } })),
    ...(message.audio ?? []).map((clip) => ({ type: 'input_audio', input_audio: { data: clip.base64, format: clip.format } })),
  ];
}

/** LlmMessage[] → OpenAI Chat Completions messages（没有素材时与输入逐项相同）。 */
export function toOpenAiMessages(messages: LlmMessage[]): Array<Record<string, unknown>> {
  const retained = retainRecentMedia(messages);
  const out: Array<Record<string, unknown>> = [];
  let pendingToolMedia: LlmMessage[] = [];
  const flushToolMedia = (): void => {
    if (pendingToolMedia.length === 0) return;
    const parts: Array<Record<string, unknown>> = [{ type: 'text', text: '以下是上面工具结果附带的素材（按工具结果顺序）：' }];
    for (const message of pendingToolMedia) {
      parts.push({ type: 'text', text: `[${message.tool_call_id ?? 'tool'}]` }, ...openAiMediaParts(message));
    }
    out.push({ role: 'user', content: parts });
    pendingToolMedia = [];
  };
  for (const message of retained) {
    if (message.role !== 'tool') flushToolMedia();
    if (!hasMedia(message)) {
      out.push(stripMedia(message) as unknown as Record<string, unknown>);
      continue;
    }
    if (message.role === 'tool') {
      out.push(stripMedia(message) as unknown as Record<string, unknown>);
      pendingToolMedia.push(message);
      continue;
    }
    const base = stripMedia(message) as unknown as Record<string, unknown>;
    out.push({ ...base, content: [{ type: 'text', text: message.content }, ...openAiMediaParts(message)] });
  }
  flushToolMedia();
  return out;
}

/** Anthropic 内容块：图片 → image 块；音频协议不支持，换成一句文字说明。 */
export function anthropicMediaBlocks(message: LlmMessage): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = (message.images ?? []).map((image) => ({
    type: 'image',
    source: { type: 'base64', media_type: image.mime, data: image.base64 },
  }));
  if ((message.audio?.length ?? 0) > 0) {
    blocks.push({ type: 'text', text: `（附带 ${message.audio!.length} 段录音：当前模型协议不支持音频输入，只能参考文字转写）` });
  }
  return blocks;
}
