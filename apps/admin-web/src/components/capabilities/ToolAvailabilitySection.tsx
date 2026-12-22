/**
 * 工具详情抽屉 ·「在哪里可用」：前台、后台两行，每行写最终状态，并列出控制它的开关（可直接拨）。
 * 原生开关与三层开关分别列，写明「两者都开才生效」；skill 层不显示（它对任何工具都不起作用）。
 * - 前台：内建前台工具 = o5-adapter 原生键 × 前台层；热注册 = 前台层（且已启用）；任务模型工具（内建 / MCP）= 前台直调清单 × 前台层；
 * - 后台：内建 = brain-tools 原生键 × 后台层（brain 面的停用态已合并两者）；MCP / 热注册 = 后台层。
 */
import { Switch, Tag, Tooltip, Typography, message } from 'antd';
import { useState, type ReactNode } from 'react';
import type { BrainToolInfo, DynamicToolView, ForegroundToolInfo } from '../../types/api';
import { useForegroundDirect } from '../../hooks/useForegroundDirect';
import { useMessages } from '../../i18n/messages';
import { NativeToolSwitch } from '../tools/NativeToolSwitch';
import { brainToolLive, isDynamicLive } from './capabilityModel';
import { LayerSwitch } from './RowControls';
import { brainNativeKeyOf } from './toolSwitchRules';
import { errorText } from './useCapabilityData';
import type { LayerControls } from './useLayerControls';

export interface ToolAvailabilitySectionProps {
  name: string;
  foreground?: ForegroundToolInfo;
  brain?: BrainToolInfo;
  dynamic?: DynamicToolView;
  controls: LayerControls;
  /** 前台直调清单的配置文件锁定提示。 */
  directLock?: string;
}

type Final = 'live' | 'notLive' | 'absent';

function SurfaceLine({ label, final, controls, both }: { label: string; final: Final; controls: ReactNode[]; both: boolean }) {
  const t = useMessages().capabilities.drawer;
  const tag = final === 'live' ? <Tag color="green">{t.live}</Tag> : final === 'notLive' ? <Tag>{t.notLive}</Tag> : <Tag>{t.absent}</Tag>;
  return (
    <div className="cap-drawer-surface" data-final={final}>
      <div className="cap-drawer-surface-head">
        <span className="cap-drawer-surface-label">{label}</span>
        {tag}
        {both && (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {t.bothRequired}
          </Typography.Text>
        )}
      </div>
      {controls}
    </div>
  );
}

function ControlLine({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="cap-drawer-control">
      <span>{label}</span>
      {children}
    </div>
  );
}

function DirectToggle({ name, brain, lockHint }: { name: string; brain: BrainToolInfo; lockHint?: string }) {
  const t = useMessages().capabilities;
  const direct = useForegroundDirect();
  const [saving, setSaving] = useState(false);
  const inList = direct.tools.has(name);
  const blocked = brain.needsAuthorization === true && !inList;
  const hint = lockHint ?? (!direct.available ? t.drawer.directUnavailable : blocked ? t.drawer.directBlocked : t.row.switchHint.direct);
  const toggle = async (on: boolean): Promise<void> => {
    setSaving(true);
    try {
      await direct.toggle(name, on);
      void message.success(on ? t.toast.directAdded(name) : t.toast.directRemoved(name));
    } catch (error) {
      void message.error(t.toast.saveFailed(errorText(error)));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Tooltip title={hint}>
      <Switch
        size="small"
        checked={inList}
        loading={saving}
        disabled={lockHint !== undefined || !direct.available || blocked}
        aria-label={t.row.switchAria.direct(name)}
        onChange={(on) => void toggle(on)}
      />
    </Tooltip>
  );
}

export function ToolAvailabilitySection({ name, foreground, brain, dynamic, controls, directLock }: ToolAvailabilitySectionProps) {
  const m = useMessages();
  const t = m.capabilities.drawer;
  const frontendLayer = (
    <ControlLine key="frontend" label={t.control.frontend}>
      <LayerSwitch name={name} layer="frontend" controls={controls} />
    </ControlLine>
  );
  const backgroundLayer = (
    <ControlLine key="background" label={t.control.background}>
      <LayerSwitch name={name} layer="background" controls={controls} />
    </ControlLine>
  );
  const dynamicStatus =
    dynamic !== undefined && dynamic.status !== 'active' ? (
      <ControlLine key="status" label={t.control.dynamicStatus}>
        <Tag>{m.capabilities.dynamic.status[dynamic.status]}</Tag>
      </ControlLine>
    ) : null;
  const isDynamic = dynamic !== undefined || brain?.source === 'dynamic';

  // 前台
  let front: { final: Final; controls: ReactNode[]; both: boolean };
  if (foreground?.source === 'builtin') {
    const native = foreground.configKey !== undefined && (
      <ControlLine key="native" label={t.control.nativeForeground}>
        <NativeToolSwitch namespace="o5-adapter" fieldKey={foreground.configKey} label={name} />
      </ControlLine>
    );
    front = { final: foreground.enabled ? 'live' : 'notLive', controls: native ? [native, frontendLayer] : [frontendLayer], both: native !== false };
  } else if (isDynamic) {
    front = { final: foreground?.enabled === true ? 'live' : 'notLive', controls: dynamicStatus === null ? [frontendLayer] : [dynamicStatus, frontendLayer], both: false };
  } else if (brain !== undefined) {
    const direct = (
      <ControlLine key="direct" label={t.control.direct}>
        <DirectToggle name={name} brain={brain} lockHint={directLock} />
      </ControlLine>
    );
    front = { final: foreground?.source === 'direct' && foreground.enabled ? 'live' : 'notLive', controls: [direct, frontendLayer], both: true };
  } else {
    front = { final: 'absent', controls: [], both: false };
  }

  // 后台
  let back: { final: Final; controls: ReactNode[]; both: boolean };
  if (brain !== undefined) {
    const key = brainNativeKeyOf(brain);
    const native = key !== undefined && (
      <ControlLine key="native" label={t.control.nativeBackground}>
        <NativeToolSwitch namespace="brain-tools" fieldKey={key} label={name} />
      </ControlLine>
    );
    // 停用的热注册工具在 brain 面里是同名停用桩（可用性照样 ok）：以热注册状态为准
    const live = brainToolLive(brain) && (dynamic === undefined || isDynamicLive(dynamic));
    const layers = native ? [native, backgroundLayer] : dynamicStatus !== null ? [dynamicStatus, backgroundLayer] : [backgroundLayer];
    back = { final: live ? 'live' : 'notLive', controls: layers, both: native !== false };
  } else if (dynamic !== undefined && isDynamicLive(dynamic)) {
    back = { final: 'notLive', controls: dynamicStatus !== null ? [dynamicStatus, backgroundLayer] : [backgroundLayer], both: false };
  } else {
    back = { final: 'absent', controls: [], both: false };
  }

  return (
    <section className="cap-drawer-section" data-section="where">
      <div className="cap-drawer-head">
        <span className="cap-drawer-title">{t.where}</span>
      </div>
      <SurfaceLine label={t.foreground} {...front} />
      <SurfaceLine label={t.background} {...back} />
    </section>
  );
}
