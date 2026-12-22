/**
 * 应用图标守卫（桌面壳的资产，放在这里是因为同一组品牌守卫都在 admin-web/test 下，
 * 而 desktop/ 自己没有 JS 测试；壳的 Rust 测试管不到这些二进制资产）。
 *
 * 钉三件事：
 * 1. icon-1024.png 就是图标源 icon-source.png 原样复制 —— 换图标只改源、跑 desktop/scripts/make-icons.sh；
 * 2. 启动页 desktop/splash/index.html 内嵌的那张 base64 PNG，与 icons/128x128.png 逐字节相同 ——
 *    换图标时漏了重嵌，用户看到的就是启动页一个图标、Dock 里另一个图标；
 * 3. 启动页里不许再出现旧版参考蓝圆角方块色值，确保启动页也使用当前小钢炮图标。
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '../../..');
const SPLASH = path.join(ROOT, 'desktop/splash/index.html');

/** 停用的参考蓝图标砖色值（底色与深一档）。 */
const RETIRED_ICON_COLORS = ['#4338E8', '#4338CA'];

function splashLogoPng(): Buffer {
  const html = fs.readFileSync(SPLASH, 'utf8');
  const match = /class="logo"[^>]*src="data:image\/png;base64,([A-Za-z0-9+/=]+)"/.exec(html);
  expect(match, '启动页里找不到内嵌的图标 <img class="logo">').not.toBeNull();
  return Buffer.from(match![1], 'base64');
}

describe('桌面应用图标', () => {
  it('icon-1024.png 与图标源 icon-source.png 逐字节相同', () => {
    const source = fs.readFileSync(path.join(ROOT, 'desktop/icon/icon-source.png'));
    const generated = fs.readFileSync(path.join(ROOT, 'desktop/icon/icon-1024.png'));
    expect(generated.equals(source)).toBe(true);
  });

  it('启动页内嵌的图标与 icons/128x128.png 逐字节相同', () => {
    const icon = fs.readFileSync(path.join(ROOT, 'desktop/src-tauri/icons/128x128.png'));
    expect(splashLogoPng().equals(icon)).toBe(true);
  });

  it('启动页里不再出现旧版参考蓝图标砖色值', () => {
    const html = fs.readFileSync(SPLASH, 'utf8');
    for (const color of RETIRED_ICON_COLORS) expect(html).not.toContain(color);
  });
});
