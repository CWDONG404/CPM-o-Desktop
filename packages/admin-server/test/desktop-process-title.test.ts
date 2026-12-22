/**
 * 桌面 sidecar 入口不能在 macOS 上设置 process.title（静态守卫）：libuv 在 Darwin 上实现 process.title 要先向 LaunchServices
 * 签到，拿的是可执行文件所在 bundle（CPM-o Desktop.app）的 Info.plist——cpm-node 会被当成这个 app 的又一个前台实例，Dock 上多出
 * 一个一直跳的「cpm-harness-desktop」图标（2026-10-05 用户真机）。任何一处无条件的 `process.title =` 回归都在这里拦下。
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SOURCES = ['desktop.ts', 'desktop-bundled.ts'].map((name) => path.resolve(__dirname, '../src', name)).filter((file) => fs.existsSync(file));

describe('desktop sidecar 的 process.title', () => {
  it('每一处赋值都带 platform !== darwin 的守卫（macOS 上设标题会让 cpm-node 出现在 Dock 里一直跳）', () => {
    expect(SOURCES.length).toBeGreaterThan(0);
    for (const file of SOURCES) {
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, index) => {
        if (!/process\.title\s*=/.test(line) || /^\s*(\/\/|\*)/.test(line)) return;
        expect(line, `${path.basename(file)}:${index + 1} 必须用 process.platform !== 'darwin' 守住`).toMatch(/process\.platform !== 'darwin'/);
      });
    }
  });
});
