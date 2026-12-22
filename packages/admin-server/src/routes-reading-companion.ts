/**
 * 浏览器伴读路由（docs/reading-companion.md；契约 @cpmo/protocol reading-companion.ts）：
 * - GET  /reading-companion/status             扩展连接状态（总开关 / 是否在监听 / 扩展在不在线 / 端口被占等）
 * - POST /reading-companion/extension/export   {reveal?}  把扩展写到 <下载目录>/cpmo-reading-companion/（端口 / 令牌写进 config.js），
 *                                              reveal=true 且是桌面版时在文件管理器里打开那个目录
 * 失败一律回机器码（fail(msg=code)）：reading_companion.not_wired 503（插件未装载）/ reading_companion.disabled 409（总开关关着）/
 * reading_companion.export_failed 500（写盘失败；细节只进日志）。给人看的话在界面渲染。
 */
import type { Response, Router } from 'express';
import { API_CODE, fail, ok, type ReadingCompanionExportErrorCode, type ReadingCompanionGateway } from '@cpmo/protocol';
import { resolveAppEnvironment } from './app-info';
import { runCommand } from './app-install';
import { HTTP_CONFLICT, HTTP_SERVICE_UNAVAILABLE } from './constants';
import { createSystemOpener } from './desktop-open';

const HTTP_INTERNAL = 500;

export interface ReadingCompanionExportOptions {
  /** 写到哪个目录下（缺省 = 应用环境的下载目录，CPM_DOWNLOADS_DIR 可改）。 */
  downloadsDir?: () => string;
  /** 是否桌面版（只有桌面版才替用户打开目录；缺省按应用环境）。 */
  desktop?: () => boolean;
  /** 在文件管理器里打开目录（测试注入；缺省走系统打开）。 */
  reveal?: (dir: string) => Promise<void>;
  /** 失败细节的日志出口（缺省写 stderr，桌面版落 desktop.log）。 */
  logError?: (line: string) => void;
}

function failWith(res: Response, status: number, code: ReadingCompanionExportErrorCode, apiCode: number): void {
  res.status(status).json(fail(code, apiCode));
}

export function registerReadingCompanionRoutes(router: Router, gateway?: ReadingCompanionGateway, options: ReadingCompanionExportOptions = {}): void {
  const downloadsDir = options.downloadsDir ?? (() => resolveAppEnvironment().downloadsDir);
  const desktop = options.desktop ?? (() => resolveAppEnvironment().desktop);
  const logError = options.logError ?? ((line: string) => void process.stderr.write(`[reading-companion] ${line}\n`));
  const reveal =
    options.reveal ??
    (async (dir: string) => {
      const result = await createSystemOpener({ run: runCommand })('path', dir);
      if (!result.ok) logError(`打开扩展目录失败（${result.code}）：${result.detail}`);
    });

  const requireGateway = (res: Response): ReadingCompanionGateway | undefined => {
    if (gateway === undefined) {
      failWith(res, HTTP_SERVICE_UNAVAILABLE, 'reading_companion.not_wired', API_CODE.INTERNAL);
      return undefined;
    }
    return gateway;
  };

  router.get('/reading-companion/status', (_req, res) => {
    const gw = requireGateway(res);
    if (gw === undefined) return;
    res.json(ok(gw.status()));
  });

  router.post('/reading-companion/extension/export', (req, res) => {
    const gw = requireGateway(res);
    if (gw === undefined) return;
    if (!gw.status().enabled) {
      failWith(res, HTTP_CONFLICT, 'reading_companion.disabled', API_CODE.CONFLICT);
      return;
    }
    let result;
    try {
      result = gw.exportExtension(downloadsDir());
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 'disabled') {
        failWith(res, HTTP_CONFLICT, 'reading_companion.disabled', API_CODE.CONFLICT);
        return;
      }
      logError(`导出扩展失败：${String(error instanceof Error ? error.message : error).slice(0, 300)}`);
      failWith(res, HTTP_INTERNAL, 'reading_companion.export_failed', API_CODE.INTERNAL);
      return;
    }
    const body = (req.body ?? {}) as { reveal?: unknown };
    if (body.reveal === true && desktop()) void reveal(result.path).catch(() => undefined);
    res.json(ok(result));
  });
}
