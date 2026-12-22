/**
 * 照片的展示面（前台 take_photo）：
 * - photoThumbSize：按原图宽高比缩进 280×320 外框（只缩不放），尺寸异常退回 4:3；formatResolution = 1920×1080；
 * - buildActivityFeed：照片按拍摄时刻与话语 / 画布穿插（接口新的在前也照样升序），同 id 只出一条（id=ph-<照片号>）；
 * - ActivityStream：照片条目渲染成 PhotoInline——缩略图（原图地址、定好的宽高，不跳版）+「照片 · 分辨率」+ 保存（a[download]）；
 *   英文界面没有写死的中文；
 * - PhotoShutterOverlay：没在倒计时什么都不出；倒计时时屏幕正中出数字，读屏念「N 秒后拍照」，整层不挡操作、层级在最上；
 * - 成果页的照片条目：标题「HH:MM 的照片」、预览「分辨率 · 大小」。
 * 本仓前端测试没有 DOM：静态渲染（renderToStaticMarkup）读 store 初始状态，播种用 helpers/ssrStore.seedStore。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PhotoInfo } from '@cpmo/protocol';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    location: { protocol: 'http:', host: '127.0.0.1', search: '' },
  };
});

import { buildActivityFeed } from '../src/store/activity';
import { ActivityStream } from '../src/components/workspace/ActivityStream';
import { PhotoShutterOverlay } from '../src/components/photos/PhotoShutterOverlay';
import { PHOTO_INLINE_BOX, formatResolution, photoThumbSize } from '../src/components/photos/photoView';
import { photoItems } from '../src/pages/ArtifactsPage';
import { photoFileName } from '../src/api/photos';
import { formatClock } from '../src/api/sessions';
import { usePhotoShutter } from '../src/store/photoShutter';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { Z_PHOTO_SHUTTER } from '../src/theme/layers';
import { seedStore } from './helpers/ssrStore';

const T0 = new Date(2020, 4, 6, 14, 0, 0).getTime();
const photo = (id: string, createdAt: number, width = 1920, height = 1080): PhotoInfo => ({
  id: `ph_${id.padStart(16, '0')}`,
  sessionId: 's1',
  width,
  height,
  bytes: 2_400_000,
  mimeType: 'image/jpeg',
  createdAt,
});

function render(node: React.ReactElement): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
});
afterEach(() => {
  seedStore(usePhotoShutter, { countdown: null, flashNonce: 0 });
});

describe('photoThumbSize / formatResolution', () => {
  it('横拍按宽缩、竖拍按高缩，等比；小图不放大；尺寸异常退回 4:3', () => {
    expect(PHOTO_INLINE_BOX).toEqual({ width: 280, height: 320 });
    expect(photoThumbSize({ width: 1920, height: 1080 })).toEqual({ width: 280, height: 158 });
    expect(photoThumbSize({ width: 1080, height: 1920 })).toEqual({ width: 180, height: 320 });
    expect(photoThumbSize({ width: 200, height: 100 })).toEqual({ width: 200, height: 100 });
    expect(photoThumbSize({ width: 0, height: 0 })).toEqual({ width: 280, height: 210 });
    expect(formatResolution({ width: 1920, height: 1080 })).toBe('1920×1080');
  });
});

describe('buildActivityFeed：照片条目', () => {
  it('按拍摄时刻与话语 / 画布穿插（输入新的在前也升序），同 id 只出一条', () => {
    const later = photo('2', T0 + 5_000);
    const earlier = photo('1', T0 + 2_000);
    const feed = buildActivityFeed({
      transcript: [
        { id: 1, role: 'user', text: '帮我拍张照', ts: T0, closed: true },
        { id: 2, role: 'assistant', text: '好，三、二、一', ts: T0 + 1_000, closed: true },
        { id: 3, role: 'user', text: '再来一张', ts: T0 + 4_000, closed: true },
      ],
      canvases: [{ canvasId: 'cv_a', title: '季度销量', createdAt: T0 + 3_000 }],
      photos: [later, earlier, later],
      delegationEvents: [],
      messagesByDelegation: {},
      interrupts: [],
    });
    expect(feed.map((item) => item.kind)).toEqual(['utterance', 'utterance', 'photo', 'canvas', 'utterance', 'photo']);
    expect(feed[2]).toEqual({ kind: 'photo', id: `ph-${earlier.id}`, ts: earlier.createdAt, photo: earlier });
    expect(feed[5]).toMatchObject({ kind: 'photo', id: `ph-${later.id}` });
  });

  it('同一时刻：话语先于照片（展平顺序稳定）', () => {
    const shot = photo('3', T0);
    const feed = buildActivityFeed({ transcript: [{ id: 1, role: 'assistant', text: '拍好了', ts: T0, closed: true }], photos: [shot], delegationEvents: [], messagesByDelegation: {}, interrupts: [] });
    expect(feed.map((item) => item.kind)).toEqual(['utterance', 'photo']);
  });
});

describe('ActivityStream：照片内联', () => {
  const shot = photo('4', T0 + 1_000);
  const stream = (photos: PhotoInfo[]) => (
    <ActivityStream transcript={[{ id: 1, role: 'user', text: '帮我拍张照', ts: T0, closed: true, turn: 1 } as never]} delegationEvents={[]} delegationMessages={{}} delegations={[]} photos={photos} />
  );

  it('缩略图用原图地址、宽高按比例定好；说明行「照片 · 1920×1080」+ 保存（a[download]）', () => {
    const html = render(stream([shot]));
    const zh = getMessages('zh-CN').photos;
    expect(html).toContain('class="cpm-photo-inline"');
    expect(html).toContain(`src="/api/v1/photos/${shot.id}/image"`);
    expect(html).toMatch(/<img[^>]*width="280"[^>]*height="158"|<img[^>]*height="158"[^>]*width="280"/);
    expect(html).toContain(`alt="${zh.alt(formatClock(shot.createdAt))}"`);
    expect(html).toContain(zh.kind);
    expect(html).toContain('1920×1080');
    expect(html).toContain(`download="${photoFileName(shot)}"`);
    expect(html).toContain(`href="/api/v1/photos/${shot.id}/image"`);
    expect(html).toContain(zh.save);
  });

  it('英文界面：照片相关文字全走文案包，没有写死的中文', () => {
    seedStore(useLocaleStore, { preference: 'en', locale: 'en' });
    const html = render(<ActivityStream transcript={[]} delegationEvents={[]} delegationMessages={{}} delegations={[]} photos={[shot]} />);
    const en = getMessages('en').photos;
    expect(html).toContain(en.kind);
    expect(html).toContain(en.save);
    expect(html).not.toMatch(/[一-鿿]/);
  });
});

describe('PhotoShutterOverlay', () => {
  it('没在倒计时：什么都不出', () => {
    expect(render(<PhotoShutterOverlay />)).toBe('');
  });

  it('倒计时：正中一枚数字，读屏念「N 秒后拍照」，整层 pointer-events:none、层级在最上', () => {
    seedStore(usePhotoShutter, { countdown: 3 });
    const html = render(<PhotoShutterOverlay />);
    expect(html).toContain('role="status"');
    expect(html).toContain(`aria-label="${getMessages('zh-CN').photos.shutter.countdownLabel(3)}"`);
    expect(html).toContain('class="cpm-photo-dial-digit"');
    expect(html).toMatch(/cpm-photo-dial-digit[^>]*>3</);
    expect(html).toContain('pointer-events:none');
    expect(html).toContain(`z-index:${Z_PHOTO_SHUTTER}`);
    expect(Z_PHOTO_SHUTTER).toBeGreaterThan(2050);
  });
});

describe('成果页照片条目', () => {
  it('标题「HH:MM 的照片」、预览「分辨率 · 大小」，按 photo-<照片号> 成条', () => {
    const shot = photo('5', T0);
    const [item] = photoItems([shot], getMessages('zh-CN').photos);
    expect(item).toMatchObject({ id: `photo-${shot.id}`, kind: 'photo', createdAt: T0, photo: shot });
    expect(item?.title).toBe(getMessages('zh-CN').photos.artifacts.title(formatClock(T0)));
    expect(item?.preview).toBe('1920×1080 · 2.3 MB');
  });
});
