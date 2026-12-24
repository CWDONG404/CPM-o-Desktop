/**
 * 自定义语言包加载器：`GET /api/v1/i18n/locales` 拿元数据，逐条取详情，注册到语言元数据 / 文案包 / 配置覆盖层。
 *
 * - 服务端合并「随包目录」（apps/admin-web/public/locales → 构建后 dist/locales）与用户目录
 *   `~/.cpm-harness/locales`（尊重 CPMO_HOME / CPM_HARNESS_HOME；同名用户文件优先）；
 * - 只注册 valid 的项；单个详情失败 / 接口不存在 / 请求失败都静默忽略（行为与没有自定义目录时完全一致）；
 * - 加载完成（无论成败）调用 finishCustomLocaleLoad()：重算 auto 系统语言匹配结果、应用待定的 ?lang=、触发重渲染。
 */
import { apiGet } from '../api/http';
import { registerCustomLocaleConfig, unregisterCustomLocaleConfig } from './config';
import {
  finishCustomLocaleLoad,
  markCustomLocalesLoading,
  registerCustomLocaleMeta,
  resetCustomLocaleLoadState,
  unregisterAllCustomLocales,
  type LocaleMeta,
} from './locale';
import { registerCustomLocaleMessages, unregisterCustomLocaleMessages } from './messages';

export interface RemoteLocaleSummary extends LocaleMeta {
  code: string;
  source?: string;
  valid?: boolean;
  error?: string;
  hasConfig?: boolean;
}

export interface RemoteLocalePayload extends LocaleMeta {
  code: string;
  messages: Record<string, unknown>;
  config?: unknown;
}

function isDict(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

let loadPromise: Promise<void> | undefined;

/** 拉取并注册全部自定义语言包（幂等：同一页面只发一轮请求）。 */
export function loadCustomLocales(): Promise<void> {
  if (loadPromise !== undefined) return loadPromise;
  markCustomLocalesLoading();
  loadPromise = (async () => {
    try {
      const list = await apiGet<{ locales?: unknown }>('/i18n/locales');
      const entries = Array.isArray(list?.locales) ? list.locales : [];
      for (const entry of entries) {
        if (!isDict(entry)) continue;
        if (entry.valid === false || entry.error !== undefined) continue;
        const listedCode = typeof entry.code === 'string' ? entry.code : '';
        if (listedCode === '') continue;
        try {
          const payload = await apiGet<unknown>(`/i18n/locales/${encodeURIComponent(listedCode)}`);
          if (!isDict(payload) || typeof payload.code !== 'string' || !isDict(payload.messages)) continue;
          const meta: Partial<LocaleMeta> = {
            ...(typeof payload.native === 'string' ? { native: payload.native } : {}),
            ...(typeof payload.english === 'string' ? { english: payload.english } : {}),
            ...(typeof payload.htmlLang === 'string' ? { htmlLang: payload.htmlLang } : {}),
            ...(typeof payload.intl === 'string' ? { intl: payload.intl } : {}),
          };
          registerCustomLocaleMeta(payload.code, meta);
          registerCustomLocaleMessages(payload.code, payload.messages);
          if (payload.config !== undefined) registerCustomLocaleConfig(payload.code, payload.config);
        } catch {
          // 单个语言包读不到 / 坏了：跳过它，其余照常
        }
      }
    } catch {
      // 没有接口 / 网络失败：按无自定义语言包处理
    } finally {
      finishCustomLocaleLoad();
    }
  })();
  return loadPromise;
}

/** 清空已注册的自定义语言包并重置加载器（测试用）。 */
export function resetCustomLocalesForTests(): void {
  loadPromise = undefined;
  unregisterAllCustomLocales();
  unregisterCustomLocaleMessages();
  unregisterCustomLocaleConfig();
  resetCustomLocaleLoadState();
}
