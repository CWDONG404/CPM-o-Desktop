/** coding 前台的 Logo 资产与管理界面保持一致。 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { ModelBestLogo } from '../src/components/brand/ModelBestLogo';

const BRAND_DIR = path.resolve(__dirname, '../src/components/brand');

describe('CPM-o Desktop 小钢炮 Logo', () => {
  it('渲染小钢炮图标并按高度等比显示', () => {
    const html = renderToStaticMarkup(<ModelBestLogo height={16.5} />);
    expect(html).toContain('<img');
    expect(html).toContain('width="16.5"');
    expect(html).toContain('height="16.5"');
    expect(html).toContain('cpmo-desktop-xiaogangpao.svg');
  });

  it('使用仓库内的图标和完整字标资源', () => {
    const icon = fs.readFileSync(path.join(BRAND_DIR, 'cpmo-desktop-xiaogangpao.svg'), 'utf8');
    const lockup = fs.readFileSync(path.join(BRAND_DIR, 'cpmo-desktop-xiaogangpao-lockup.svg'), 'utf8');
    expect(icon).toContain('viewBox="0 0 128 128"');
    expect(lockup).toContain('viewBox="0 0 560 176"');
  });
});
