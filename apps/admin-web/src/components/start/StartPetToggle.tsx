/**
 * 开始页的桌宠开关（pages/StartPage.tsx：开始按钮右侧「音频设备」按钮后面，同款大号圆形图标按钮；单独成模块便于单测——test/start-pet-toggle.test.tsx）：
 * - 只在桌面客户端（CPM-o Desktop.app）里出现：GET /app/info 的 desktop=true（useAppInfo，与「音频设备」面板同一判断）——桌宠只在桌面客户端里有；
 *   浏览器里打开界面时不出，也不去读 pet 配置；服务端没有 pet 配置面（旧服务端）/ 读失败 / 还没读到时同样不出（位置是绝对定位，出现时不挤动别的东西）；
 * - 两态（契约 docs/desktop-pet.md §2）：开 = 桌宠此刻显示（pet.enabled=true 且 pinMode≠hidden）→ 强调色高亮 + 醒着的猫；
 *   关 = pet.enabled=false，或已开启但暂时隐藏（pinMode=hidden）→ 普通态 + 睡着的猫。aria-pressed 跟随；悬停说明当前状态与点了会怎样；
 *   高亮不用实心主色：首页只有「开始说话」一个主操作，桌宠又默认开着——标准档用浅强调色底 + 主色描边 + 深一档的强调色图标
 *   （ACCENT_HOVER：浅色方案更深、暗色方案更亮，两边对比都够），液态玻璃档用 type=primary（theme/glass-a2.css 3d 节：
 *   通透玻璃 + 主色描边 + 深主色图标），都比开始按钮轻一档；
 * - 点击写 pet 配置（PUT /config/pet：与 设置 › 桌宠「显示桌宠」开关同一个配置项、同一条写入路径 updateConfigNamespace + 配置缓存失效）：
 *   开着 → enabled=false（壳关桌宠窗口，主面板若被隐藏则自动显示）；关着 → enabled=true，暂时隐藏中再连带 pinMode=always_on_top
 *   （= 设置页状态行「显示桌宠」写的值）。写完后 admin-server 的 PetAnnouncer 打 pet 行，壳 reconcile 建 / 关桌宠窗口（契约 §3）；
 *   写入在路上时按目标态显示（乐观），配置重拉完再按真实值；失败回到原态并提示；
 * - 配置文件锁了要改的键（服务端会 400 拒写）：按钮禁用，悬停说明当前状态 + 由哪个文件提供；
 * - 会话进行中开始页本来就不在（直接跳对话页）；连接中（开始按钮禁用）不禁用它——桌宠开关与会话无关，随时可切。
 * 结构：纯函数（状态 / 写入值 / 写入动作）→ StartPetToggleView（纯 props，单测直接渲染）→ StartPetToggle（接 hooks）。
 * 文案全部来自 m.start.pet（六语）；锁定说明复用配置表单的 fileLockHint。
 */
import { useState, type CSSProperties } from 'react';
import Icon from '@ant-design/icons';
import { useQueryClient } from '@tanstack/react-query';
import { Button, Tooltip, message, type ButtonProps } from 'antd';
import { useAppInfo } from '../../desktop/useAppInfo';
import { useConfig } from '../../hooks/useConfig';
import { useMessages, type Messages } from '../../i18n/messages';
import { useGlass } from '../../theme/appearance';
import { ACCENT_HOVER, ACCENT_SOFT_BG } from '../../theme/tokens';
import type { ConfigNamespaceDescriptor } from '../../types/api';
import { fileLockHint } from '../ConfigForm';
import { PET_NAMESPACE, createPetDeps, describeError, petVisibility, readPetConfig, type PetActionDeps } from '../settings/PetPanel';

export type StartPetText = Messages['start']['pet'];

/** 开关的三种真实状态：on = 桌宠显示中；off = pet.enabled=false；hidden = 已开启但暂时隐藏（按「关」的样子显示，点了就显示出来）。 */
export type StartPetState = 'on' | 'off' | 'hidden';

const ENABLED_KEY = 'enabled';
const PIN_MODE_KEY = 'pinMode';
/** 「显示桌宠」写回的置顶方式（= 设置页状态行 / 壳菜单「窗口 › 显示桌宠」写的值，契约 §4）。 */
const SHOW_PIN_MODE = 'always_on_top';
/** 配置查询的根键（与 hooks/useConfig 一致；按前缀失效 = pet 面 + 注册表一起重拉，设置页同步）。 */
const CONFIG_QUERY_ROOT = ['config'] as const;

// ─── 纯函数 ─────────────────────────────────────────────────────────────

/** pet 配置描述 → 开关状态（未加载为 undefined）。 */
export function startPetState(descriptor: Pick<ConfigNamespaceDescriptor, 'fields'> | undefined): StartPetState | undefined {
  const config = readPetConfig(descriptor);
  if (config === undefined) return undefined;
  const visibility = petVisibility(config);
  return visibility === 'shown' ? 'on' : visibility;
}

/** 点一下要写的值与目标态；要改的键被配置文件锁住时只给 lock（锁定说明），不给 patch。 */
export interface StartPetToggleAction {
  target: StartPetState;
  patch?: Record<string, unknown>;
  lock?: string;
}

/**
 * 开着 → enabled=false；关着 → enabled=true（pinMode 还是 hidden 时连带改回 always_on_top，免得开了也看不见）；
 * 暂时隐藏中（enabled 已是 true）→ pinMode=always_on_top。后两种 = 设置页状态行「显示桌宠」petShowPatch 的口径。
 */
export function startPetToggleAction(descriptor: ConfigNamespaceDescriptor | undefined): StartPetToggleAction | undefined {
  const state = startPetState(descriptor);
  if (state === undefined) return undefined;
  const patch: Record<string, unknown> = state === 'on' ? { [ENABLED_KEY]: false } : state === 'off' ? { [ENABLED_KEY]: true } : { [PIN_MODE_KEY]: SHOW_PIN_MODE };
  if (state === 'off' && readPetConfig(descriptor)?.pinMode === 'hidden') patch[PIN_MODE_KEY] = SHOW_PIN_MODE;
  const target: StartPetState = state === 'on' ? 'off' : 'on';
  const lock = fileLockHint(descriptor, Object.keys(patch));
  return lock !== undefined ? { target, lock } : { target, patch };
}

/** 悬停说明：可点时「状态 + 点了会怎样」；被锁时「状态」+ 换行 + 锁定说明。 */
export function startPetTooltip(state: StartPetState, text: StartPetText, lock?: string): string {
  return lock !== undefined ? `${text.state[state]}\n${lock}` : text.tooltip[state];
}

/** 切换：没有可写的值（被锁）或已在写时不动；写入在路上时报目标态（乐观显示），配置重拉完撤掉；失败撤掉并报错。 */
export async function togglePet(
  context: { action: StartPetToggleAction | undefined; busy: boolean },
  deps: PetActionDeps & { onPending(target: StartPetState | null): void; onError(error: unknown): void },
): Promise<void> {
  const action = context.action;
  if (action?.patch === undefined || context.busy) return;
  deps.onPending(action.target);
  try {
    await deps.save(action.patch);
  } catch (error) {
    deps.onPending(null);
    deps.onError(error);
    return;
  }
  // 重拉失败由配置查询自己处理；这里只管撤掉乐观态
  await deps.refresh().catch(() => undefined);
  deps.onPending(null);
}

// ─── 图标：猫头（醒着 = 开；睡着 = 关）────────────────────────────────────────

/**
 * 猫头轮廓（24 网格画，视框裁到猫头外沿留一圈边：轮廓占满约 84%，与旁边耳机等 antd 线框图标的视觉大小、线粗一致）。
 * 醒着 = 两颗实心圆眼；睡着 = 两道下弯的弧（闭眼）——两态不只靠颜色区分。
 */
const CAT_VIEWBOX = '2.6 2.8 18.8 18.8';
const CAT_HEAD = 'M4.1 12.7 4.7 4.3l4.8 3.2Q12 6.7 14.5 7.5l4.8-3.2.6 8.4c0 4.3-3.5 7.3-7.9 7.3s-7.9-3-7.9-7.3Z';
const CAT_SLEEPING_EYES = 'M7.5 12.9q1.5 1.5 3 0M13.5 12.9q1.5 1.5 3 0';
const CAT_NOSE = 'M11.15 16h1.7l-.85.95Z';

function CatSvg({ awake }: { awake: boolean }) {
  return (
    <svg viewBox={CAT_VIEWBOX} width="1em" height="1em" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden focusable="false">
      <path d={CAT_HEAD} />
      {awake ? (
        <>
          <circle cx={9} cy={12.9} r={1.45} fill="currentColor" stroke="none" />
          <circle cx={15} cy={12.9} r={1.45} fill="currentColor" stroke="none" />
        </>
      ) : (
        <path d={CAT_SLEEPING_EYES} />
      )}
      <path d={CAT_NOSE} fill="currentColor" strokeWidth={0.9} />
    </svg>
  );
}

const AwakeCat = () => <CatSvg awake />;
const SleepingCat = () => <CatSvg awake={false} />;

// ─── 视图 ───────────────────────────────────────────────────────────────

export interface StartPetToggleViewProps {
  text: StartPetText;
  /** 显示的状态（写入在路上时 = 目标态）。 */
  state: StartPetState;
  /** 被配置文件锁住的说明（有 = 按钮禁用）。 */
  lock?: string;
  /** 液态玻璃档：开着用 type=primary（玻璃 3d 节的通透描边）；标准档开着用浅强调色底。 */
  glass: boolean;
  onToggle(): void;
}

/** 标准档「开」：主色描边（color=primary + variant=outlined，悬停描边随主题加深）上再铺浅强调色底、图标用深一档的强调色。 */
const STANDARD_ON_STYLE: CSSProperties = { background: ACCENT_SOFT_BG, color: ACCENT_HOVER };

/** 三种外观对应的 Button 属性：玻璃档开 = type=primary；标准档开 = 主色描边 + 浅底；关 / 被锁 = 默认按钮。 */
function toggleLook(on: boolean, glass: boolean, locked: boolean): Pick<ButtonProps, 'type' | 'color' | 'variant' | 'style'> {
  if (!on || locked) return { type: 'default' };
  return glass ? { type: 'primary' } : { color: 'primary', variant: 'outlined', style: STANDARD_ON_STYLE };
}

export function StartPetToggleView({ text, state, lock, glass, onToggle }: StartPetToggleViewProps) {
  const on = state === 'on';
  const locked = lock !== undefined;
  return (
    // Tooltip 包一层 span：禁用的按钮不发鼠标事件，悬停说明挂在外层才看得到（锁定说明正是这时要看的）
    <Tooltip title={<span style={{ whiteSpace: 'pre-line' }}>{startPetTooltip(state, text, lock)}</span>}>
      <span className="cpm-start-pet-trigger" style={{ display: 'inline-flex' }}>
        <Button
          className="cpm-start-pet-toggle"
          data-state={state}
          aria-label={text.label}
          aria-pressed={on}
          shape="circle"
          size="large"
          icon={<Icon component={on ? AwakeCat : SleepingCat} />}
          disabled={locked}
          onClick={onToggle}
          {...toggleLook(on, glass, locked)}
        />
      </span>
    </Tooltip>
  );
}

// ─── 容器 ───────────────────────────────────────────────────────────────

/** 读 pet 配置 + 写入（只在桌面客户端里挂载，浏览器里不发 /config/pet 请求）。 */
function StartPetToggleConnected() {
  const m = useMessages();
  const text = m.start.pet;
  const glass = useGlass();
  const queryClient = useQueryClient();
  const config = useConfig(PET_NAMESPACE);
  const [pending, setPending] = useState<StartPetState | null>(null);
  const descriptor = config.data;
  const actual = startPetState(descriptor);
  // 还没读到 / 首次就读失败（旧服务端没有 pet 面）：不出；读到过之后重拉失败照旧按上次的值显示（不让按钮闪没）
  if (actual === undefined) return null;
  const action = startPetToggleAction(descriptor);
  const deps = createPetDeps(() => queryClient.invalidateQueries({ queryKey: CONFIG_QUERY_ROOT }));
  const toggle = (): void => {
    void togglePet(
      { action, busy: pending !== null },
      { ...deps, onPending: setPending, onError: (error) => void message.error(text.toggleFailed(describeError(error))) },
    );
  };
  return <StartPetToggleView text={text} state={pending ?? actual} {...(action?.lock !== undefined ? { lock: action.lock } : {})} glass={glass} onToggle={toggle} />;
}

/** 开始页的桌宠开关：只在桌面客户端里出现。 */
export function StartPetToggle() {
  const desktop = useAppInfo().data?.desktop === true;
  return desktop ? <StartPetToggleConnected /> : null;
}
