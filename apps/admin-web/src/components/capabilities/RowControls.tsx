/**
 * 工具行上的小部件：三层开关（受控，只有前台 / 后台两层）、「某层已关」警示 + 一键恢复、可用性标记、数据徽标（需授权 / 按需装载 / 定义体积）。
 * 徽标只表达数据，不做装饰；颜色语义：红 = 需要处理的风险，橙 = 缺配置 / 层被单独关掉，灰 = 中性信息。
 */
import { Button, Switch, Tag, Tooltip } from 'antd';
import { Link, useLocation } from 'react-router-dom';
import type { BrainToolInfo } from '../../types/api';
import { useMessages } from '../../i18n/messages';
import { STATUS_OK_FILL } from '../../theme/tokens';
import { availabilityView, heavyDefinition, type ToolLayer } from './toolSwitchRules';
import type { LayerControls } from './useLayerControls';

export function LayerSwitch({ name, layer, controls, hint }: { name: string; layer: ToolLayer; controls: LayerControls; hint?: string }) {
  const m = useMessages();
  const t = m.capabilities.row;
  return (
    <Tooltip title={controls.readOnlyHint ?? hint ?? t.switchHint[layer]}>
      <Switch
        size="small"
        checked={controls.value(name, layer)}
        disabled={!controls.writable}
        loading={controls.isPending(name, layer)}
        aria-label={t.switchAria[layer](name)}
        data-layer={layer}
        onChange={(value) => void controls.set(name, layer, value)}
      />
    </Tooltip>
  );
}

/** 主开关是原生键 / 直调清单、而对应三层被单独关掉时：橙色 tag + 「恢复」（写该层 = true）。 */
export function LayerOffTag({ name, layer, controls }: { name: string; layer: ToolLayer; controls: LayerControls }) {
  const t = useMessages().capabilities.row;
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }} data-warn={`${layer}-layer-off`}>
      <Tooltip title={t.layerOffHint[layer]}>
        <Tag color="orange">{t.layerOff[layer]}</Tag>
      </Tooltip>
      <Tooltip title={controls.readOnlyHint ?? t.layerOffHint[layer]}>
        <Button
          size="small"
          type="link"
          style={{ padding: 0, height: 'auto' }}
          disabled={!controls.writable}
          loading={controls.isPending(name, layer)}
          aria-label={t.restoreAria(name)}
          onClick={(event) => {
            event.stopPropagation();
            void controls.set(name, layer, true);
          }}
        >
          {t.restore}
        </Button>
      </Tooltip>
    </span>
  );
}

/**
 * 可用性：ok 只给淡色点；缺密钥 / 不可用 / 被别的配置面停用给 tag + 「去配置」；被本行开关停用不另标。
 * 「去配置」相对当前位置生成：指向能力页自己的配置面（brain-tools / agent-runner / tool-registry）时打开本页设置抽屉并定位字段。
 */
export function AvailabilityMark({ availability }: { availability: BrainToolInfo['availability'] }) {
  const t = useMessages().capabilities.row;
  const location = useLocation();
  const view = availabilityView(availability, location);
  if (view.kind === 'switched_off') return null;
  if (view.kind === 'ok') {
    return (
      <Tooltip title={view.detail}>
        <span className="cap-dot" style={{ background: STATUS_OK_FILL }} role="img" aria-label={view.detail} data-availability="ok" />
      </Tooltip>
    );
  }
  const color = view.kind === 'missing_key' ? 'orange' : view.kind === 'unavailable' ? 'red' : undefined;
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }} data-availability={view.kind}>
      <Tooltip title={view.detail}>
        <Tag color={color}>{t.availability[view.kind]}</Tag>
      </Tooltip>
      {view.href !== undefined && (
        <Link to={view.href} style={{ fontSize: 12 }} onClick={(event) => event.stopPropagation()}>
          {t.configure}
        </Link>
      )}
    </span>
  );
}

/** 数据徽标：需授权 / 按需装载 / 定义 x 字符（> 3000）。 */
export function ToolBadges({ tool }: { tool: Pick<BrainToolInfo, 'needsAuthorization' | 'deferred' | 'definitionChars'> }) {
  const t = useMessages().capabilities.row;
  const heavy = heavyDefinition(tool.definitionChars);
  return (
    <>
      {tool.needsAuthorization === true && (
        <Tooltip title={t.needsAuthHint}>
          <Tag data-badge="needs-auth">{t.needsAuth}</Tag>
        </Tooltip>
      )}
      {tool.deferred === true && (
        <Tooltip title={t.deferredHint}>
          <Tag data-badge="deferred">{t.deferred}</Tag>
        </Tooltip>
      )}
      {heavy !== undefined && (
        <Tooltip title={t.heavyHint}>
          <Tag data-badge="heavy">{t.heavy(heavy)}</Tag>
        </Tooltip>
      )}
    </>
  );
}
