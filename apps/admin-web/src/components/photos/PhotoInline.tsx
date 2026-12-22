/**
 * 对话流内联照片（前台 take_photo 拍下的那张）：
 * - 缩略图按原图宽高比缩进 280×320 的外框（尺寸渲染前就定好，加载完成不跳版），圆角 + 细边，与画布内联卡同一套边框 / 圆角口径；
 * - 点缩略图 → antd Image 预览原图（可缩放旋转，Esc 退出）；
 * - 下面一行小字说明：相机图标 + 1920×1080 + 保存（浏览器 a[download] / 桌面写进「下载」）。拍摄时刻不重复写——
 *   行右侧的隐式时间戳（ActivityRow，悬停 / 聚焦才显）已经给了，和其它条目同一口径；
 * - 图片取不到（照片被删 / 文件丢失）：同尺寸占位 + 一句说明，保存置灰。
 * 靠左排（与画布、卡片一样是助手这边产出的内容），不进对话气泡。
 */
import { useState } from 'react';
import { Image } from 'antd';
import { CameraOutlined, EyeOutlined } from '@ant-design/icons';
import type { PhotoInfo } from '@cpmo/protocol';
import { photoImageUrl } from '../../api/photos';
import { formatClock } from '../../api/sessions';
import { useMessages } from '../../i18n/messages';
import { BORDER_SUBTLE, FONT_UTILITY, RADIUS_BASE, SURFACE_SUBTLE, TEXT_SECONDARY, TEXT_TERTIARY } from '../../theme/tokens';
import { PhotoSaveButton } from './PhotoSaveButton';
import { formatResolution, photoThumbSize } from './photoView';

export function PhotoInline({ photo }: { photo: PhotoInfo }) {
  const words = useMessages().photos;
  const [failed, setFailed] = useState(false);
  const size = photoThumbSize(photo);
  const alt = words.alt(formatClock(photo.createdAt));
  return (
    <figure className="cpm-photo-inline" style={{ margin: 0, width: size.width, maxWidth: '100%' }}>
      <div
        title={failed ? undefined : words.previewHint}
        style={{ width: size.width, height: size.height, borderRadius: RADIUS_BASE, overflow: 'hidden', border: `1px solid ${BORDER_SUBTLE}`, background: SURFACE_SUBTLE }}
      >
        {failed ? (
          <div role="img" aria-label={alt} style={{ height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 6, color: TEXT_TERTIARY, fontSize: 12, padding: 12, textAlign: 'center' }}>
            <CameraOutlined style={{ fontSize: 20 }} aria-hidden />
            {words.missing}
          </div>
        ) : (
          <Image
            src={photoImageUrl(photo.id)}
            alt={alt}
            width={size.width}
            height={size.height}
            loading="lazy"
            draggable={false}
            style={{ objectFit: 'cover', display: 'block' }}
            preview={{ mask: <EyeOutlined aria-hidden style={{ fontSize: 18 }} /> }}
            onError={() => setFailed(true)}
          />
        )}
      </div>
      {/* 说明行只放相机图标 + 分辨率 + 保存：竖拍缩略图只有 180 宽，再多一个「照片」字样就会折行（图标已表意，读屏念 aria-label） */}
      <figcaption style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 4, minHeight: 24, fontSize: 11, color: TEXT_SECONDARY, whiteSpace: 'nowrap' }}>
        <CameraOutlined role="img" aria-label={words.kind} style={{ fontSize: 12, color: TEXT_TERTIARY }} />
        <span style={{ fontFamily: FONT_UTILITY }}>{formatResolution(photo)}</span>
        <span style={{ flex: 1 }} />
        <PhotoSaveButton photo={photo} compact disabled={failed} />
      </figcaption>
    </figure>
  );
}
