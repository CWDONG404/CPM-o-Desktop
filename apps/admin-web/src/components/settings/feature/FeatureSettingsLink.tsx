/**
 * 「去配置」类站内链接：指向某配置面（字段）的设置入口，相对当前位置（featureSettingsUrl.settingsHrefFrom）——
 * 在它的功能页上就是在当前地址上叠加 ?settings=（打开本页抽屉并定位，不换 tab、不丢 hash），
 * 在别的页面上就跳到那一页的抽屉，不是页内家的配置面落设置弹窗深链。仍是 <a href>：可在新标签页打开，静态渲染可断言。
 */
import { Link, type LinkProps } from 'react-router-dom';
import { useSettingsHref } from './useFeatureSettings';

export interface FeatureSettingsLinkProps extends Omit<LinkProps, 'to'> {
  namespace: string;
  field?: string;
}

export function FeatureSettingsLink({ namespace, field, ...rest }: FeatureSettingsLinkProps) {
  const href = useSettingsHref(namespace, field);
  return <Link to={href} data-settings-ns={namespace} {...rest} />;
}
