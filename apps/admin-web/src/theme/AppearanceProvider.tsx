/**
 * 外观的 React 侧接线：
 * - AppearanceConfigProvider：antd ConfigProvider 按渲染模式在 antdTheme / antdGlassTheme 间切换
 *   （两套主题在模块载入时按当前配色定值，暗色方案已带 darkAlgorithm；陶土 + 标准模式时传的仍是与改造前逐项相同的 antdTheme）；
 * - AppearanceSync：配置中心 appearance 面 → applyAppearanceConfig（配置加载前由首帧缓存 / 壳状态兜底；
 *   配置与页面在用的风格 / 配色不一致时由它更新首帧缓存后整页重载一次）。
 * 设置页的读写直接用 theme/appearance 的 setTheme / setPalette / useAppearance。
 */
import { useEffect, type ReactNode } from 'react';
import { ConfigProvider } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { useConfig } from '../hooks/useConfig';
import { antdGlassTheme, antdTheme } from './antdTheme';
import { applyAppearanceConfig, parseAppearanceConfig, useAppearance } from './appearance';

export const APPEARANCE_NAMESPACE = 'appearance';

export function AppearanceConfigProvider({ children }: { children: ReactNode }) {
  const glass = useAppearance((resolved) => resolved.theme === 'glass');
  return (
    <ConfigProvider locale={zhCN} theme={glass ? antdGlassTheme : antdTheme}>
      {children}
    </ConfigProvider>
  );
}

/** 配置 → store（放在 QueryClientProvider 里，渲染 null）。 */
export function AppearanceSync(): null {
  const { data } = useConfig(APPEARANCE_NAMESPACE);
  useEffect(() => {
    applyAppearanceConfig(parseAppearanceConfig(data));
  }, [data]);
  return null;
}
