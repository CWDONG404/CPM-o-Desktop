/**
 * 功能页「设置」抽屉（评审 X2；页内家契约见 ../pageHomes.ts）。功能页按此 import：
 * - useFeatureSettings(feature)：地址 ?settings= / ?settingsField= → open / focus；openSettings / close / hrefFor；
 * - FeatureSettingsButton：页头「设置」按钮；FeatureSettingsDrawer：抽屉本体（内容 FeatureSettingsBody）；
 * - FeatureSettingsLink / useSettingsHref：页面里「去配置」类链接（任意配置面，相对当前位置）；
 * - 纯函数：featureSettingsUrl（地址读写、能力页定位 trigger）、featureGroups（分组与落点）。
 */
export { FeatureSettingsBody, type FeatureSettingsBodyProps } from './FeatureSettingsBody';
export { FeatureSettingsButton, type FeatureSettingsButtonProps } from './FeatureSettingsButton';
export { FeatureSettingsDrawer, releaseSettingsChrome, type FeatureSettingsDrawerProps } from './FeatureSettingsDrawer';
export { FeatureSettingsLink, type FeatureSettingsLinkProps } from './FeatureSettingsLink';
export { useFeatureSettings, useSettingsHref, ownNamespaceOf, type FeatureSettingsController } from './useFeatureSettings';
export * from './featureSettingsUrl';
export * from './featureGroups';
