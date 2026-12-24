/**
 * 应用级语言提供者：拉取并注册自定义语言包、按当前语言切 antd 内置文案、同步 <html lang>。
 * 放在 App 内（main.tsx 的外层 ConfigProvider 不动；antd 的 ConfigProvider 可嵌套，内层 locale 覆盖外层）。
 * 自定义语言包异步加载完成后 store 的 locale / revision 变化会触发这里的 effect 与 ConfigProvider 更新。
 */
import { useEffect, type ReactNode } from 'react';
import { ConfigProvider } from 'antd';
import { antdLocaleFor } from './antd';
import { loadCustomLocales } from './customLocales';
import { localeMeta, useLocale } from './locale';

export function AppLocaleProvider({ children }: { children: ReactNode }) {
  const locale = useLocale();
  useEffect(() => {
    void loadCustomLocales();
  }, []);
  useEffect(() => {
    document.documentElement.lang = localeMeta(locale).htmlLang;
  }, [locale]);
  return <ConfigProvider locale={antdLocaleFor(locale)}>{children}</ConfigProvider>;
}
