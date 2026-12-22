/**
 * 账户扩展点的消费面（所有公共代码只从这里取东西，不直接碰任何提供方文件）。
 *
 * 自带提供方的装载：`import.meta.glob('./providers/*.tsx', { eager: true })` —— 目录里有文件就在模块求值期
 * 被静态引入并自行注册；目录空着 / 整个目录不在（公开发行）时 glob 返回空集，构建与类型检查都不会出错。
 * 这一条是整个扩展点能「装得回来」的关键：公共代码里不能出现指向提供方文件的静态 import，
 * 否则少一个文件就是 TS2307 + 打包失败。
 *
 * 用法：
 * - 会话 useAccountSession()：没有提供方 → ACCOUNT_ABSENT（已问过、不支持、未登录），所有入口据此隐藏；
 * - 组件挂点 <AccountSettingsCard /> 等：没有提供方 → 渲染 null（§6「空值隐藏入口」）；
 * - 纯函数挂点 isManagedActiveId / releaseManagedChoice：没有提供方 → false / 恒等。
 */
import type { ReactElement } from 'react';
import type { OnboardingTrack } from '../../components/onboarding/steps';
import { Route } from 'react-router-dom';
import type { ConfigNamespaceDescriptor } from '../../types/api';
import {
  ACCOUNT_ABSENT,
  accountProvider,
  type AccountBlockingRow,
  type AccountKeyAction,
  type AccountKeyBlock,
  type AccountModelsStepProps,
  type AccountSession,
} from './registry';

// 自带提供方（公开发行里这个目录不存在，glob 得到空集）。只要副作用，不要返回值。
void import.meta.glob('./providers/*.tsx', { eager: true });

export {
  ACCOUNT_ABSENT,
  accountProvider,
  isManagedActiveId,
  registerAccountProvider,
  type AccountBlockingRow,
  type AccountKeyAction,
  type AccountKeyBlock,
  type AccountModelsStepProps,
  type AccountProvider,
  type AccountRoute,
  type AccountSession,
} from './registry';

/** 当前账户会话；没有提供方时恒为「不支持」。 */
export function useAccountSession(): AccountSession {
  return accountProvider()?.useSession() ?? ACCOUNT_ABSENT;
}

/** 必需项没就绪时，提供方要不要把其中一行换成自己的说法（没有提供方 → undefined，照通用那句）。 */
export function useAccountKeyBlock(blocking: readonly AccountBlockingRow[]): AccountKeyBlock | undefined {
  return accountProvider()?.useKeyBlock?.(blocking);
}

/** 侧栏状态点落到账户那一项时的提示与落点（没有提供方 → undefined）。 */
export function useAccountKeyAction(): AccountKeyAction | undefined {
  return accountProvider()?.useKeyAction?.();
}

/** 引导步骤栏里「接入模型」那一步的副标题（没有提供方 → undefined，不加副标题）。 */
export function useAccountOnboardingBrief(track: OnboardingTrack): string | undefined {
  return accountProvider()?.useOnboardingBrief?.(track);
}

/** activeEntryId 指向代管来源时，已保存列表卡片里的一句说明（没有提供方 → undefined，不出这一行）。 */
export function useAccountManagedActiveNote(): string | undefined {
  return accountProvider()?.useManagedActiveNote?.();
}

/** 保存自定义条目时让出代管的选中记录；没有提供方时原样返回。 */
export function releaseManagedChoice(changed: Record<string, unknown>, descriptor: ConfigNamespaceDescriptor | undefined): Record<string, unknown> {
  return accountProvider()?.releaseManagedChoice?.(changed, descriptor) ?? changed;
}

/** 设置 › 模型与端点 顶部的账户卡。 */
export function AccountSettingsCard(): ReactElement | null {
  const Card = accountProvider()?.SettingsCard;
  return Card !== undefined ? <Card /> : null;
}

/** 侧栏最底部的账号行。 */
export function AccountSidebarRow({ collapsed }: { collapsed: boolean }): ReactElement | null {
  const Row = accountProvider()?.SidebarRow;
  return Row !== undefined ? <Row collapsed={collapsed} /> : null;
}

/** 开始页「开始」按钮下的模型下拉（登录后才有）。 */
export function AccountStartPickers({ disabled }: { disabled: boolean }): ReactElement | null {
  const Pickers = accountProvider()?.StartPickers;
  return Pickers !== undefined ? <Pickers disabled={disabled} /> : null;
}

/** 开始页「还不能开始」行尾的补充。 */
export function AccountStartNotice(): ReactElement | null {
  const Notice = accountProvider()?.StartNotice;
  return Notice !== undefined ? <Notice /> : null;
}

/** 引导的「接入模型」分岔步（没有提供方时这一步根本不在流程里，见 onboardingFlowSteps）。 */
export function AccountModelsStep(props: AccountModelsStepProps): ReactElement | null {
  const Step = accountProvider()?.OnboardingModelsStep;
  return Step !== undefined ? <Step {...props} /> : null;
}

/** 提供方要的顶层独立路由（不套应用外壳）；没有就是空数组。 */
export function accountRoutes(): readonly ReactElement[] {
  return (accountProvider()?.routes ?? []).map((route) => <Route key={route.path} path={route.path} element={route.element} />);
}
