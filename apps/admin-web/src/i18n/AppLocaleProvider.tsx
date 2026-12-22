/**
 * 应用级语言提供者：按当前语言切 antd 内置文案、同步 <html lang>。
 * 放在 App 内（main.tsx 的外层 ConfigProvider 不动；antd 的 ConfigProvider 可嵌套，内层 locale 覆盖外层）。
 */
import { useEffect, type ReactNode } from 'react';
import { ConfigProvider } from 'antd';
import { ANTD_LOCALES } from './antd';
import { LOCALE_META, useLocale } from './locale';

export function AppLocaleProvider({ children }: { children: ReactNode }) {
  const locale = useLocale();
  useEffect(() => {
    document.documentElement.lang = LOCALE_META[locale].htmlLang;
  }, [locale]);
  return <ConfigProvider locale={ANTD_LOCALES[locale]}>{children}</ConfigProvider>;
}
