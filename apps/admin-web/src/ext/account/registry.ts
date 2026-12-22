/**
 * 账户提供方（可选扩展点）的契约与注册表。
 *
 * 本发行可以带一个「账户」提供方：用公司 / 组织账号登录后，由服务端代管模型端点与 Key，用户不用自己填。
 * 它是**可选**的——注册表为空时所有挂点自然消失（会话恒为 ACCOUNT_ABSENT，组件挂点渲染 null，
 * 纯函数挂点退化成恒等），整套界面回到「自己配置模型」的形态，这个形态本来就是一等公民
 * （后端没有账户路由时就是它，见 components/onboarding/steps.ts 的 accountAvailable=false 分支）。
 *
 * 契约故意只收**挂点**，不收任何提供方内部概念（登录方式、模型池形态、Key 怎么存都是提供方自己的事）：
 * 这样换一个提供方不需要改这里，也不需要改任何消费点。
 *
 * 注册在模块求值期完成（见 ./index.tsx 的 import.meta.glob），所以 React 渲染开始时注册表已经定型，
 * 下面那些 `provider?.useXxx()` 的条件调用在同一个构建里恒定，不会出现 hook 顺序漂移。
 */
import type { ComponentType, ReactNode } from 'react';
import type { OnboardingStep, OnboardingTrack } from '../../components/onboarding/steps';
import type { ConfigNamespaceDescriptor } from '../../types/api';

/** 账户会话状态。没有提供方时恒为 ACCOUNT_ABSENT。 */
export interface AccountSession {
  /** 本发行带了账户提供方、且后端也支持（提供方自己判定）。 */
  supported: boolean;
  /** 已经问过后端（成功或确定不支持）；false = 还在问，入口先别出。 */
  loaded: boolean;
  loggedIn: boolean;
  /** 登录后的显示名（没有就不带）。 */
  name?: string;
}

/** 没有账户提供方（或提供方说用不了）时的恒定值：已问过、不支持、未登录。 */
export const ACCOUNT_ABSENT: AccountSession = { supported: false, loaded: true, loggedIn: false };

/** 就绪清单里「必需项没就绪」的一行（结构取自 setupModel.SetupRow，这里只用得着三个字段）。 */
export interface AccountBlockingRow {
  key: string;
  title: string;
  href: string;
}

/**
 * 「还不能开始」被账户托管的模型挡住时的专门一句（例：账户已登录、后台用的是代管模型、但本机还没填 Key）。
 * others = 除它之外还没就绪的必需项（空 = 只缺这一项，行尾动作可以直达）。
 */
export interface AccountKeyBlock {
  text: string;
  action: string;
  others: readonly AccountBlockingRow[];
  open: () => void;
}

/** 侧栏状态点落到账户那一项时的提示与落点。 */
export interface AccountKeyAction {
  hint: string;
  open: () => void;
}

/** 引导「接入模型」分岔步的挂点属性（分岔本身是通用的，见 components/onboarding/steps.ts）。 */
export interface AccountModelsStepProps {
  step: OnboardingStep;
  track: OnboardingTrack;
  onNext: () => void;
  onSkip: () => void;
  /** 选「自己配置（进阶）」。 */
  onCustom: () => void;
  /** 回到「用账户接入」这一支。 */
  onUseAccount: () => void;
}

/** 不套应用外壳的顶层路由（例：登录回跳结果页）。 */
export interface AccountRoute {
  path: string;
  element: ReactNode;
}

export interface AccountProvider {
  /** 机器码，日志与排查用。 */
  id: string;
  useSession(): AccountSession;
  /** 必需项没就绪时，提供方是否要把其中一行换成自己的说法。 */
  useKeyBlock?(blocking: readonly AccountBlockingRow[]): AccountKeyBlock | undefined;
  /** 侧栏状态点落到账户那一项时的提示与落点。 */
  useKeyAction?(): AccountKeyAction | undefined;
  /** 引导步骤栏里「接入模型」那一步的副标题（选了进阶 / 已登录各一句；没有就不加副标题）。 */
  useOnboardingBrief?(track: OnboardingTrack): string | undefined;
  /** activeEntryId 指向代管来源时，已保存列表卡片里的一句说明。 */
  useManagedActiveNote?(): string | undefined;
  /** activeEntryId 是不是「由提供方代管的选择」（代管时自定义列表里没有条目算使用中）。 */
  isManagedActiveId?(value: string): boolean;
  /** 用户在进阶步骤里真的改了字段 = 选了自定义，把代管的选中记录让出来。 */
  releaseManagedChoice?(changed: Record<string, unknown>, descriptor: ConfigNamespaceDescriptor | undefined): Record<string, unknown>;
  /** 设置 › 模型与端点 顶部的账户卡。 */
  SettingsCard?: ComponentType;
  /** 侧栏最底部的账号行。 */
  SidebarRow?: ComponentType<{ collapsed: boolean }>;
  /** 开始页「开始」按钮下的模型下拉。 */
  StartPickers?: ComponentType<{ disabled: boolean }>;
  /** 开始页「还不能开始」那一行的行尾补充（登录链接 / 填 Key 链接）。 */
  StartNotice?: ComponentType;
  /** 引导的「接入模型」分岔步。 */
  OnboardingModelsStep?: ComponentType<AccountModelsStepProps>;
  /** 不套外壳的顶层路由。 */
  routes?: readonly AccountRoute[];
}

let registered: AccountProvider | undefined;

/**
 * 自带提供方在模块求值期调用一次（见 ./providers）。重复注册以最后一次为准；
 * 传 undefined 等于「没有提供方」（单测换装假提供方后复原用）。
 */
export function registerAccountProvider(provider: AccountProvider | undefined): void {
  registered = provider;
}

/** 当前提供方；没有就是 undefined（公开发行的缺省形态）。 */
export function accountProvider(): AccountProvider | undefined {
  return registered;
}

/** activeEntryId 指向的是不是「提供方代管的选择」；没有提供方时一律不是。 */
export function isManagedActiveId(value: string): boolean {
  return registered?.isManagedActiveId?.(value) === true;
}
