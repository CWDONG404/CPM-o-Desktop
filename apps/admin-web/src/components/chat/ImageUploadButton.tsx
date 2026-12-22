/**
 * 语音栏的「上传图片」按钮（从 chat/VoiceBar 拆出，行为不变）：只收 JPEG / PNG / WebP、≤ 5 MB；
 * MiniCPM-o 5.5 的 video_frames 契约只接受 JPEG——统一缩放到长边 ≤ 2048 并转成 JPEG 后经 store.sendImage 送进会话。
 */
import { PictureOutlined } from '@ant-design/icons';
import { Button, Tooltip, Upload, message } from 'antd';
import { useInteractionSessionStore } from '../../store/interactionSession';
import { useMessages, type Messages } from '../../i18n/messages';

/** 图片上传相关文案（纯函数里按参数传入，避免依赖 hook）。 */
type ImageWords = Messages['chat']['voiceBar']['image'];

const IMAGE_MAX_EDGE = 2_048;
const IMAGE_UPLOAD_MAX_BYTES = 5 * 1024 * 1024;
const IMAGE_UPLOAD_MAX_BASE64_CHARS = Math.ceil(IMAGE_UPLOAD_MAX_BYTES / 3) * 4;
const ACCEPTED_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

function loadImage(file: File, words: ImageWords): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      resolve(image);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error(words.decodeFailed));
    };
    image.src = url;
  });
}

/** MiniCPM-o 5.5 的 video_frames 契约只接受 JPEG；上传图片统一缩放并转成 JPEG 后再进入 Fork。 */
async function encodeImageForSession(file: File, words: ImageWords): Promise<string> {
  const image = await loadImage(file, words);
  const scale = Math.min(1, IMAGE_MAX_EDGE / Math.max(image.naturalWidth, image.naturalHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  const context = canvas.getContext('2d');
  if (context === null) throw new Error(words.unsupportedBrowser);
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  const dataUrl = canvas.toDataURL('image/jpeg', 0.9);
  const comma = dataUrl.indexOf(',');
  if (comma < 0) throw new Error(words.encodeFailed);
  return dataUrl.slice(comma + 1);
}

export function ImageUploadButton({ disabled }: { disabled: boolean }) {
  const words = useMessages().chat.voiceBar.image;
  const sendImage = useInteractionSessionStore((state) => state.sendImage);
  return (
    <Upload
      accept={ACCEPTED_TYPES.join(',')}
      showUploadList={false}
      disabled={disabled}
      beforeUpload={async (file) => {
        if (!ACCEPTED_TYPES.includes(file.type)) {
          void message.error(words.typeError);
          return Upload.LIST_IGNORE;
        }
        if (file.size > IMAGE_UPLOAD_MAX_BYTES) {
          void message.error(words.tooLarge);
          return Upload.LIST_IGNORE;
        }
        try {
          const data = await encodeImageForSession(file, words);
          if (data.length > IMAGE_UPLOAD_MAX_BASE64_CHARS) {
            void message.error(words.stillTooLarge);
            return Upload.LIST_IGNORE;
          }
          if (sendImage({ data, mimeType: 'image/jpeg' })) void message.success(words.sent);
        } catch (error) {
          void message.error(error instanceof Error ? error.message : String(error));
        }
        return Upload.LIST_IGNORE;
      }}
    >
      <Tooltip title={words.upload}>
        <Button aria-label={words.upload} icon={<PictureOutlined />} disabled={disabled} />
      </Tooltip>
    </Upload>
  );
}
