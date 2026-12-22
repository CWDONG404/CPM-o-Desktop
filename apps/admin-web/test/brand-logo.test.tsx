/** CPM-o Desktop 品牌资产守卫。界面 Logo 使用小钢炮图标，完整字标保存在同目录。 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { ModelBestLogo } from '../src/components/brand/ModelBestLogo';

const BRAND_DIR = path.resolve(__dirname, '../src/components/brand');

function readBrandAsset(name: string): string {
  return fs.readFileSync(path.join(BRAND_DIR, name), 'utf8');
}

describe('CPM-o Desktop 小钢炮 Logo', () => {
  it('渲染小钢炮图标并按高度等比显示', () => {
    const html = renderToStaticMarkup(<ModelBestLogo height={16.5} />);
    expect(html).toContain('<img');
    expect(html).toContain('width="16.5"');
    expect(html).toContain('height="16.5"');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('cpmo-desktop-xiaogangpao.svg');
  });

  it('提供图标和完整字标两个候选资源', () => {
    const icon = readBrandAsset('cpmo-desktop-xiaogangpao.svg');
    const lockup = readBrandAsset('cpmo-desktop-xiaogangpao-lockup.svg');
    expect(icon).toContain('viewBox="0 0 128 128"');
    expect(lockup).toContain('viewBox="0 0 560 176"');
    expect(lockup).toContain('CPM-o Desktop');
  });

  it('带 label 时作为可访问图片呈现', () => {
    const html = renderToStaticMarkup(<ModelBestLogo label="CPM-o Desktop" />);
    expect(html).toContain('alt="CPM-o Desktop"');
    expect(html).not.toContain('aria-hidden');
  });
});
