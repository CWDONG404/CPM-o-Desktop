/**
 * antd 组件库自带语言包与本应用语言的映射（日期选择器、分页、空态等内置文案）。
 */
import type { Locale as AntdLocale } from 'antd/es/locale';
import enUS from 'antd/locale/en_US';
import frFR from 'antd/locale/fr_FR';
import jaJP from 'antd/locale/ja_JP';
import koKR from 'antd/locale/ko_KR';
import ruRU from 'antd/locale/ru_RU';
import zhCN from 'antd/locale/zh_CN';
import type { Locale } from './locale';

export const ANTD_LOCALES: Record<Locale, AntdLocale> = {
  'zh-CN': zhCN,
  en: enUS,
  fr: frFR,
  ru: ruRU,
  ja: jaJP,
  ko: koKR,
};
