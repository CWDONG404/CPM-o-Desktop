/**
 * 自定义语言包只读 API（`/api/v1/i18n/locales*`）：
 * - GET /i18n/locales          自定义语言包元数据列表（随包 + 用户目录合并；坏文件标 valid=false + error）
 * - GET /i18n/locales/:code    单个语言包 JSON（messages + 可选 config，已校验清洗）
 *
 * 每次请求现读磁盘，用户改了 `~/.cpm-harness/locales/<code>.json` 刷新页面即生效。
 * 目录扫描/校验在 i18n-locales.ts；测试可经 createApiRouter({ customLocales: { userDir, bundledDir } }) 注入目录。
 */
import { Router } from 'express';
import { API_CODE, fail, ok } from '@cpmo/protocol';
import { HTTP_BAD_REQUEST, HTTP_NOT_FOUND } from './constants';
import { listCustomLocales, readCustomLocale, resolveCustomLocaleDirs } from './i18n-locales';

export interface I18nRouteOptions {
  customLocales?: {
    userDir?: string;
    bundledDir?: string;
    webDist?: string;
  };
}

export function registerI18nRoutes(router: Router, options: I18nRouteOptions = {}): void {
  router.get('/i18n/locales', (_req, res) => {
    const dirs = resolveCustomLocaleDirs(options.customLocales ?? {});
    res.json(ok({ locales: listCustomLocales(dirs) }));
  });

  router.get('/i18n/locales/:code', (req, res) => {
    const dirs = resolveCustomLocaleDirs(options.customLocales ?? {});
    const result = readCustomLocale(dirs, req.params.code ?? '');
    if (!result.ok) {
      if (result.reason === 'invalid_code') {
        res.status(HTTP_BAD_REQUEST).json(fail('i18n.invalid_locale_code', API_CODE.BAD_REQUEST));
        return;
      }
      if (result.reason === 'not_found') {
        res.status(HTTP_NOT_FOUND).json(fail('i18n.locale_not_found', API_CODE.NOT_FOUND));
        return;
      }
      res.status(HTTP_BAD_REQUEST).json(fail('i18n.locale_invalid', API_CODE.BAD_REQUEST));
      return;
    }
    res.json(ok(result.payload));
  });
}
