/**
 * 一个 tab 的三层开关控制面：一次批量读（useToolSwitches(names)，替代逐个工具一条 GET），写入走批量 PUT；
 * 只暴露前台 / 后台两层（skill 层对任何工具都不起作用，界面上不出现）。
 * 三层开关没取到（加载中 / 旧服务端没有批量路由）或 tools.switchOverrides 由配置文件提供时只读，tooltip 说明原因。
 */
import { message } from 'antd';
import { useState } from 'react';
import { useToolSwitches } from '../../hooks/useToolSwitches';
import { useMessages } from '../../i18n/messages';
import type { ToolSwitchesEntry } from '../../types/api';
import type { ToolLayer } from './toolSwitchRules';
import { errorText } from './useCapabilityData';

export interface LayerControls {
  /** 已取到的条目（没取到 → undefined，调用方据此走推断 / 不提示）。 */
  entry(name: string): ToolSwitchesEntry | undefined;
  /** 某层当前值（没取到时按服务端缺省口径：热注册工具前台层缺省关，其余开）。 */
  value(name: string, layer: ToolLayer): boolean;
  set(name: string, layer: ToolLayer, value: boolean): Promise<void>;
  isPending(name: string, layer: ToolLayer): boolean;
  writable: boolean;
  /** 只读原因（配置文件锁定 / 读取失败）；可写时 undefined。 */
  readOnlyHint?: string;
}

export function useLayerControls(names: readonly string[], dynamicNames: ReadonlySet<string>, fileHint: string | undefined): LayerControls {
  const m = useMessages();
  const switches = useToolSwitches(names);
  const [pending, setPending] = useState<string | undefined>(undefined);
  const loaded = switches.query.data !== undefined;
  const readOnlyHint = fileHint ?? (switches.query.error != null ? m.capabilities.row.switchesUnavailable : undefined);
  return {
    entry: (name) => (loaded ? switches.get(name, dynamicNames.has(name)) : undefined),
    value: (name, layer) => switches.get(name, dynamicNames.has(name))[layer],
    set: async (name, layer, value) => {
      setPending(`${name}:${layer}`);
      try {
        await switches.setLayer([name], layer, value, dynamicNames);
        void message.success(m.capabilities.toast.layerSaved(name));
      } catch (error) {
        void message.error(m.capabilities.toast.saveFailed(errorText(error)));
      } finally {
        setPending(undefined);
      }
    },
    isPending: (name, layer) => pending === `${name}:${layer}`,
    writable: loaded && fileHint === undefined,
    ...(readOnlyHint !== undefined ? { readOnlyHint } : {}),
  };
}
