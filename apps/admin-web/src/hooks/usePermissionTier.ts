/**
 * 权限档位（配置中心 namespace `permission`，key `tier`）：设置页「权限」栏与开始页共用。
 * 读走 useConfig 缓存；写走 useConfigMutation（保存即热生效，brain 下一次工具轮按新档位问）。
 * permission.tier 由配置文件提供时（配置文件 > 设置页 > 默认）不发请求、直接提示改文件；
 * 服务端拒写（400）等失败一律把中文 msg 弹出来，不再静默吞掉。
 */
import { message } from 'antd';
import { fileLockHint } from '../components/ConfigForm';
import { useMessages } from '../i18n/messages';
import { useConfig, useConfigMutation } from './useConfig';
import type { PermissionTier } from '../store/sessionPrefs';

const NAMESPACE = 'permission';
const TIERS: readonly PermissionTier[] = ['cautious', 'standard', 'hands-off'];

export function usePermissionTier(): {
  tier: PermissionTier;
  loaded: boolean;
  setTier(next: PermissionTier): void;
  saving: boolean;
  /** 档位由配置文件提供时的提示（控件可据此置灰 + tooltip）；非文件来源为 undefined。 */
  fileHint: string | undefined;
} {
  const m = useMessages();
  const { data } = useConfig(NAMESPACE);
  const mutation = useConfigMutation(NAMESPACE);
  const raw = data?.fields.find((field) => field.key === 'tier')?.value;
  const tier = TIERS.includes(raw as PermissionTier) ? (raw as PermissionTier) : 'standard';
  const fileHint = fileLockHint(data, ['tier']);
  return {
    tier,
    loaded: data !== undefined,
    setTier: (next) => {
      if (fileHint !== undefined) {
        void message.warning(fileHint);
        return;
      }
      mutation.mutate(
        { tier: next },
        { onError: (error) => void message.error(m.common.saveFailed(error instanceof Error ? error.message : String(error))) },
      );
    },
    saving: mutation.isPending,
    fileHint,
  };
}
