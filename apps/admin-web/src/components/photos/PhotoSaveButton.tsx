/**
 * 照片「保存」按钮（对话流内联 / 成果页详情共用）：
 * - 浏览器：就是一个同源 <a href download>，浏览器自己下载原图（文件名 cpmo-photo-YYYYMMDD-HHMMSS.jpg）；
 * - 桌面客户端：WebView 不可靠地处理 a[download]，点击时拦下来——取回原图 → base64 → POST /app/save-download
 *   写进「下载」并在文件管理器里选中（desktop 判定在点击时取，不依赖首屏时桌面信息是否已到）。
 */
import { useState } from 'react';
import { Button, Tooltip, message } from 'antd';
import { DownloadOutlined } from '@ant-design/icons';
import type { PhotoInfo } from '@cpmo/protocol';
import { saveDownload } from '../../api/app';
import { fetchPhotoBlob, photoFileName, photoImageUrl } from '../../api/photos';
import { isDesktop } from '../../desktop/bridge';
import { useMessages } from '../../i18n/messages';
import { blobToBase64 } from '../../utils/photoCapture';
import { TEXT_SECONDARY } from '../../theme/tokens';

/** 桌面版保存：取原图 → 交后端写进「下载」并选中；返回落盘路径。 */
export async function savePhotoToDownloads(photo: Pick<PhotoInfo, 'id' | 'createdAt'>): Promise<string> {
  const blob = await fetchPhotoBlob(photo.id);
  const content = await blobToBase64(blob);
  const { file } = await saveDownload(photoFileName(photo), content, 'base64', { reveal: true });
  return file;
}

export function PhotoSaveButton({ photo, compact = false, disabled = false }: { photo: PhotoInfo; compact?: boolean; disabled?: boolean }) {
  const words = useMessages().photos;
  const [saving, setSaving] = useState(false);
  return (
    <Tooltip title={words.saveHint}>
      <Button
        size="small"
        type={compact ? 'text' : 'default'}
        icon={<DownloadOutlined />}
        href={photoImageUrl(photo.id)}
        download={photoFileName(photo)}
        loading={saving}
        disabled={disabled}
        onClick={(event) => {
          if (!isDesktop()) return; // 浏览器：交给 a[download]
          event.preventDefault();
          if (saving) return;
          setSaving(true);
          savePhotoToDownloads(photo)
            .then((file) => void message.success(words.savedToast(file.split(/[\\/]/).pop() ?? file)))
            .catch((error: unknown) => void message.error(words.saveFailed(error instanceof Error ? error.message : String(error))))
            .finally(() => setSaving(false));
        }}
        // 紧凑档（内联说明行）：文字按钮、次要色，不和缩略图抢视线；置灰时让 antd 的禁用色生效
        style={compact ? { paddingInline: 6, height: 24, fontSize: 12, ...(disabled ? {} : { color: TEXT_SECONDARY }) } : undefined}
      >
        {words.save}
      </Button>
    </Tooltip>
  );
}
