import os from 'node:os';
import path from 'node:path';
import { defineConfig } from 'vitest/config';

/**
 * 配置文件层隔离：config-center 未拿到 ctx.configFile 时回退 CPM_CONFIG_FILE → ~/.cpm-harness/config.json，
 * 而配置文件优先于 DB——测试若读到开发机的真实配置文件会被它左右。统一指向一个不存在的路径（勿在此创建文件）。
 */
const ISOLATED_CONFIG_FILE = path.join(os.tmpdir(), 'cpm-harness-vitest-isolated', 'no-such-config.json');
/**
 * 语音转写默认开启后，本机模型缺失时会在启动后自动下载（约 228MB）——测试一律关掉（CPM_ASR_AUTO_DOWNLOAD=0），
 * 绝不让单测 / e2e 真的从网上下模型；要测自动下载的用例显式传插件选项 autoDownload: true 并给假下载源。
 */
const ASR_AUTO_DOWNLOAD_OFF = '0';
/** 声纹锁同理（mode 非 off 且缺模型时会自动下载约 27MB）：测试一律关掉，要测的用例显式传 autoDownload: true + 假下载源。 */
const SPEAKER_LOCK_AUTO_DOWNLOAD_OFF = '0';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    env: { CPM_CONFIG_FILE: ISOLATED_CONFIG_FILE, CPM_ASR_AUTO_DOWNLOAD: ASR_AUTO_DOWNLOAD_OFF, CPM_SPEAKER_LOCK_AUTO_DOWNLOAD: SPEAKER_LOCK_AUTO_DOWNLOAD_OFF },
  },
});
