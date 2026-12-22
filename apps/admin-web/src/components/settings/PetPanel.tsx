/**
 * 设置 › 桌宠（独立分组；契约 docs/desktop-pet.md §9）。用户反馈 10-10：行形态——名称在前、控件在后、长说明进右侧解释面板。
 * - 状态行（IA 1015 · 08-07：只在「已开启但暂时隐藏」pet.enabled=true 且 pinMode=hidden 时出）：状态点 +「暂时隐藏中」+「显示桌宠」
 *   （写 pinMode=always_on_top，与壳菜单「窗口 › 显示桌宠」写的值一致；要改的键被配置文件锁住时不给按钮）。
 *   桌宠关着（enabled=false）时不出状态行：紧凑行里的「显示桌宠」开关就是唯一的表达，不再重复说一遍。
 * - 角色一行：下拉（GET /pet/role-packages/index.json 的静态清单，按展示顺序；标了 disabled: true 的条目跳过——契约 §6），
 *   选项显示「名称 · 渲染器（· 默认）」；选中 = PUT pet.role（updateConfigNamespace）后让 ['config'] 缓存失效并等重拉（选中态跟上）；
 *   配置文件写了 pet.role 时下拉只读 + 锁；配置里的角色不在可用清单里（未知 id / 被停用）时名称旁给警告并在解释面板里如实提示
 *   「按默认角色显示」（契约 §2：未知 id 运行时回落默认角色，不剔除）。解释面板 meta = 渲染器 / 作者 / 许可 / 版本。
 * - pet 面其余字段由分组的 CompactNamespaceRows（exclude role）渲染；「在浏览器预览」是分组页脚一行（PetPreviewRow：
 *   window.open('/pet', '_blank')——桌面客户端里同源新窗口会被桌面桥交给系统浏览器，预览页本来就是给浏览器看的）。
 *
 * 结构：PetPanel（接 hooks 与写入）→ PetPanelView（纯 props，单测直接渲染）；纯函数（清单解析 / 配置解析 / 视图数据 / 写入动作）在前半部分。
 * 文案全部来自 m.settings.pet（六语；角色名 / 作者 / 许可是角色包清单里的数据，原样显示）。
 */
import { useRef, useState } from 'react';
import { Alert, Button, Select, Spin, Tooltip, message } from 'antd';
import { ExclamationCircleOutlined, ExportOutlined, LoadingOutlined, LockOutlined } from '@ant-design/icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { updateConfigNamespace } from '../../api/admin';
import { useConfig } from '../../hooks/useConfig';
import { useMessages, type Messages } from '../../i18n/messages';
import type { ConfigNamespaceDescriptor } from '../../types/api';
import { fileLockHint, isFileProvided } from '../ConfigForm';
import { SettingRow } from './compact/SettingRow';
import { useFocusFlash } from './compact/useFocusFlash';

export type PetText = Messages['settings']['pet'];

/** 配置 namespace（= core PET_NAMESPACE）。 */
export const PET_NAMESPACE = 'pet';
/** 角色包清单（public/pet/ 由 Vite 原样拷进 dist/pet/，admin-server 静态托管为 /pet/...；契约 §6）。 */
export const PET_ROLE_INDEX_URL = '/pet/role-packages/index.json';
/** 浏览器预览页（契约 §1 / §7：不透明、无穿透、右键弹页内菜单）。 */
export const PET_PREVIEW_URL = '/pet';
/** 角色清单查询键（不挂在 'config' 下：写配置后的失效不必重拉静态清单）。 */
export const PET_ROLE_INDEX_QUERY_KEY = ['pet-role-index'] as const;

const ROLE_KEY = 'role';
const PIN_MODE_KEY = 'pinMode';
const ENABLED_KEY = 'enabled';
/** 本面板自绘成行、不交给通用紧凑行的字段（分组的 exclude 与二级弹窗同口径）。 */
export const PET_OWN_FIELDS: readonly string[] = [ROLE_KEY];
/** 「显示桌宠」写回的置顶方式（= 壳菜单「窗口 › 显示桌宠」写的值，契约 §4）。 */
const SHOW_PIN_MODE = 'always_on_top';
const HIDDEN_PIN_MODE = 'hidden';
/** 配置查询的根键（与 hooks/useConfig 的 QUERY_KEY_CONFIG 一致；按前缀失效 = 本 namespace + registry 一起重拉）。 */
const CONFIG_QUERY_ROOT = ['config'] as const;
/** 静态清单随应用版本走，几分钟内复用即可。 */
const ROLE_INDEX_STALE_MS = 5 * 60_000;
/** 合法的 CSS 颜色写法（清单里的 theme.accent 只收这些；其它写法丢掉）。 */
const COLOR_PATTERN = /^(#[0-9a-f]{3,4}|#[0-9a-f]{6}|#[0-9a-f]{8}|(?:rgb|hsl)a?\([\d\s.,%/+-]+\))$/i;
/** 角色下拉宽度（px）。 */
export const ROLE_SELECT_WIDTH = 220;

// ─── 纯函数：清单解析 / 配置解析 / 视图数据 ─────────────────────────────────

/** 渲染器（清单里只认 orb，其余一律按 live2d——原 RolePackageManifest 的缺省）。 */
export type PetRenderer = 'live2d' | 'orb';

/** 角色包清单里本面板用到的字段（原 RolePackageManifest 的子集；index.json = `{ roles: RolePackageManifest[] }`）。 */
export interface PetRoleManifestLike {
  id: string;
  name: string;
  version?: string;
  author?: string;
  license?: string;
  renderer?: PetRenderer;
  theme?: { accent?: string };
  /** 这一条是清单的默认角色（配置留空时用它）。 */
  default?: boolean;
  /** 角色包自己标了停用（皮肤 / 口型异常、运行时不支持等）：设置页与桌宠页都跳过（契约 §6）。 */
  disabled?: boolean;
  /** 停用原因（只给维护者看，界面不显示）。 */
  disabledReason?: string;
}

/** 解析后的一个角色（字段已规范化）。 */
export interface PetRoleEntry {
  id: string;
  /** 名称（清单没写时用 id）。 */
  name: string;
  renderer: PetRenderer;
  version?: string;
  author?: string;
  license?: string;
  /** 主题色（合法的 CSS 颜色才收；否则 undefined）。 */
  accent?: string;
  /** 清单把这一条标成了默认角色。 */
  default?: boolean;
}

const nonEmpty = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined);
const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/** index.json → 可用角色列表（防御性解析：disabled: true / 缺 id / id 重复的条目跳过；名称缺省用 id；renderer 只认 orb；不合法的主题色丢掉）。 */
export function parseRoleIndex(raw: unknown): PetRoleEntry[] {
  const roles = asRecord(raw)?.roles;
  if (!Array.isArray(roles)) return [];
  const seen = new Set<string>();
  const out: PetRoleEntry[] = [];
  for (const item of roles) {
    const entry = asRecord(item);
    const id = nonEmpty(entry?.id);
    if (entry === undefined || id === undefined || entry.disabled === true || seen.has(id)) continue;
    seen.add(id);
    const accent = nonEmpty(asRecord(entry.theme)?.accent);
    const version = nonEmpty(entry.version);
    const author = nonEmpty(entry.author);
    const license = nonEmpty(entry.license);
    out.push({
      id,
      name: nonEmpty(entry.name) ?? id,
      renderer: entry.renderer === 'orb' ? 'orb' : 'live2d',
      ...(version !== undefined ? { version } : {}),
      ...(author !== undefined ? { author } : {}),
      ...(license !== undefined ? { license } : {}),
      ...(accent !== undefined && COLOR_PATTERN.test(accent) ? { accent } : {}),
      ...(entry.default === true ? { default: true as const } : {}),
    });
  }
  return out;
}

/** fetch 的最小形状（单测注入假实现）。 */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Pick<Response, 'ok' | 'status' | 'headers' | 'json'>>;

/** 取角色清单：非 2xx 抛 `HTTP <status>`；不是 JSON（SPA 回退把缺失的静态文件答成 index.html）按清单缺失报，不抛晦涩的解析错误。 */
export async function fetchPetRoleIndex(fetchImpl: FetchLike = (input, init) => fetch(input, init)): Promise<PetRoleEntry[]> {
  const response = await fetchImpl(PET_ROLE_INDEX_URL, { cache: 'no-cache' });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const type = response.headers.get('content-type') ?? '';
  if (!type.includes('json')) throw new Error(`HTTP ${response.status} · ${type === '' ? 'no content-type' : type}`);
  return parseRoleIndex(await response.json());
}

/** 配置描述里 pet 面本面板关心的当前值（未加载时 undefined）。 */
export interface PetConfigValues {
  /** 当前角色 id（没有 / 不是字符串时 undefined）。 */
  role: string | undefined;
  /** 默认角色（注册表 role.defaultValue；缺省为空串 = 未配置，此时由角色清单决定，见 registryDefaultRoleId）。 */
  defaultRole: string | undefined;
  /** 显示桌宠（缺省视为开，与 core 默认一致）。 */
  enabled: boolean;
  pinMode: string | undefined;
}

export function readPetConfig(descriptor: Pick<ConfigNamespaceDescriptor, 'fields'> | undefined): PetConfigValues | undefined {
  if (descriptor === undefined) return undefined;
  const field = (key: string) => descriptor.fields.find((item) => item.key === key);
  const role = field(ROLE_KEY);
  const pinMode = field(PIN_MODE_KEY)?.value;
  return {
    role: nonEmpty(role?.value),
    defaultRole: nonEmpty(role?.defaultValue),
    enabled: field(ENABLED_KEY)?.value !== false,
    pinMode: typeof pinMode === 'string' ? pinMode : undefined,
  };
}

/** 桌宠此刻按配置该不该出现：shown / off（pet.enabled=false）/ hidden（pet.pinMode=hidden，暂时隐藏）。 */
export type PetVisibility = 'shown' | 'off' | 'hidden';

export function petVisibility(config: PetConfigValues | undefined): PetVisibility {
  if (config === undefined) return 'shown';
  if (!config.enabled) return 'off';
  return config.pinMode === HIDDEN_PIN_MODE ? 'hidden' : 'shown';
}

/**
 * 「显示桌宠」要写的值：关着就打开、暂时隐藏就改回始终置顶（两样都要时一次写）。
 * 已经显示 / 未加载 → undefined；要改的键里有被配置文件锁住的（服务端会 400 拒写）→ undefined（不给按钮）。
 */
export function petShowPatch(descriptor: ConfigNamespaceDescriptor | undefined): Record<string, unknown> | undefined {
  const config = readPetConfig(descriptor);
  if (descriptor === undefined || config === undefined) return undefined;
  const patch: Record<string, unknown> = {};
  if (!config.enabled) patch[ENABLED_KEY] = true;
  if (config.pinMode === HIDDEN_PIN_MODE) patch[PIN_MODE_KEY] = SHOW_PIN_MODE;
  const keys = Object.keys(patch);
  if (keys.length === 0) return undefined;
  const locked = descriptor.fields.some((field) => keys.includes(field.key) && isFileProvided(field));
  return locked ? undefined : patch;
}

/** 角色卡数据（下拉选项 + 解释面板 meta 共用）。 */
export interface PetRoleCardInfo extends PetRoleEntry {
  /** 渲染器的显示名（当前语言）。 */
  rendererLabel: string;
  isDefault: boolean;
}

/** 清单 + 文案 → 角色卡（顺序 = 清单顺序；默认角色打角标）。 */
export function buildRoleCards(roles: readonly PetRoleEntry[], text: PetText, defaultRole: string): PetRoleCardInfo[] {
  return roles.map((role) => ({ ...role, rendererLabel: text.renderers[role.renderer], isDefault: role.id === defaultRole }));
}

/** 清单声明的默认角色 id：标了 `default: true` 的第一条，都没标就第一条（空清单 → undefined）。与 pet/roles.defaultRoleOf 同口径。 */
export function registryDefaultRoleId(roles: readonly PetRoleEntry[]): string | undefined {
  return (roles.find((role) => role.default === true) ?? roles[0])?.id;
}

/** 角色的附加标签：渲染器 → 默认。 */
export function roleTags(card: PetRoleCardInfo, text: PetText): string[] {
  return card.isDefault ? [card.rendererLabel, text.defaultBadge] : [card.rendererLabel];
}

/** 下拉选项的显示文字：`Hijiki · Live2D · 默认`。 */
export function roleOptionLabel(card: PetRoleCardInfo, text: PetText): string {
  return [card.name, ...roleTags(card, text)].join(' · ');
}

/** 角色行的解释面板 meta：渲染器 / 作者 / 许可 / 版本（有什么给什么；没选中已知角色时空表）。 */
export function roleHelpMeta(card: PetRoleCardInfo | undefined, text: PetText): Array<{ label: string; value: string }> {
  if (card === undefined) return [];
  const meta = [{ label: text.meta.renderer, value: card.rendererLabel }];
  if (card.author !== undefined) meta.push({ label: text.meta.author, value: card.author });
  if (card.license !== undefined) meta.push({ label: text.meta.license, value: card.license });
  if (card.version !== undefined) meta.push({ label: text.meta.version, value: card.version });
  return meta;
}

/** 角色清单查询的三态（容器从 useQuery 换算；单测直接造）。 */
export type PetRoleIndexState = { status: 'loading' } | { status: 'error'; error: string } | { status: 'ready'; roles: readonly PetRoleEntry[] };

/** 视图里的角色区状态。 */
export interface PetRolesView {
  status: PetRoleIndexState['status'];
  /** status=error 时的原因（错误原文）。 */
  error?: string;
  cards: readonly PetRoleCardInfo[];
}

/** 错误 → 一句原因（Error 取 message，其余转字符串）。 */
export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 视图数据的输入（容器从 hooks 取；单测直接造）。 */
export interface PetViewInputs {
  text: PetText;
  /** GET /config/pet（未加载为 undefined）。 */
  descriptor: ConfigNamespaceDescriptor | undefined;
  index: PetRoleIndexState;
}

/** 角色行的名称 / 说明（注册表 pet.role 的 uiHint，已按语言覆盖；注册表没到时文案包兜底）。 */
export interface RoleFieldText {
  label: string;
  help?: string;
}

export interface PetPanelViewProps {
  text: PetText;
  roles: PetRolesView;
  /** 当前角色（配置值；没设置时 = 默认角色）。 */
  selectedRole: string;
  /** 配置里的角色不在可用清单里（未知 id / 被停用；清单已加载且非空时才判断）。 */
  unknownRole?: string;
  /** 角色下拉只读原因（配置文件提供了 pet.role）。 */
  roleLock?: string;
  visibility: PetVisibility;
  /** 「显示桌宠」可点（petShowPatch 给得出值）。 */
  canShow: boolean;
  /** 角色行的名称 / 说明。 */
  roleField: RoleFieldText;
  /** 正在写的角色 id（写入在路上时下拉暂不可点）。 */
  pending: string | null;
  /** 「显示桌宠」写入在路上。 */
  showing: boolean;
  /** 深链命中要高亮的行（data-key）。 */
  flashKey?: string | null;
  onSelectRole(id: string): void;
  onShow(): void;
  onRetryRoles(): void;
}

export type PetViewModel = Omit<PetPanelViewProps, 'pending' | 'showing' | 'flashKey' | 'onSelectRole' | 'onShow' | 'onRetryRoles'>;

/** 注册表 pet.role 字段的名称 / 说明；没到时文案包兜底（「角色」+ roleIntro）。 */
export function roleFieldText(descriptor: Pick<ConfigNamespaceDescriptor, 'fields'> | undefined, text: PetText): RoleFieldText {
  const field = descriptor?.fields.find((item) => item.key === ROLE_KEY);
  const help = field?.uiHint.help;
  return { label: field?.uiHint.label ?? text.roleTitle, help: help !== undefined && help !== '' ? help : text.roleIntro };
}

/** hooks 的原始输入 → 面板视图数据：选中项按配置（没设置按默认角色）；配置文件提供了 role 时下拉只读；不在可用清单里的角色如实提示。 */
export function buildPetViewModel(inputs: PetViewInputs): PetViewModel {
  const { text, descriptor, index } = inputs;
  const config = readPetConfig(descriptor);
  const indexRoles = index.status === 'ready' ? index.roles : [];
  // 默认角色：配置注册表给了就听它（部署可以在 core 侧钉死），没给（缺省空串）就按角色清单的 default: true → 第一条
  const defaultRole = config?.defaultRole ?? registryDefaultRoleId(indexRoles) ?? '';
  const selectedRole = config?.role ?? defaultRole;
  const cards = index.status === 'ready' ? buildRoleCards(indexRoles, text, defaultRole) : [];
  const unknown = index.status === 'ready' && cards.length > 0 && !cards.some((card) => card.id === selectedRole);
  const roleLock = fileLockHint(descriptor, [ROLE_KEY]);
  return {
    text,
    roles: { status: index.status, ...(index.status === 'error' ? { error: index.error } : {}), cards },
    selectedRole,
    ...(unknown ? { unknownRole: selectedRole } : {}),
    ...(roleLock !== undefined ? { roleLock } : {}),
    visibility: petVisibility(config),
    canShow: petShowPatch(descriptor) !== undefined,
    roleField: roleFieldText(descriptor, text),
  };
}

/** 角色行的解释正文：字段说明（注册表 / roleIntro）+ 未知角色提示 + 只读提示。 */
export function roleHelpText(view: Pick<PetViewModel, 'roleField' | 'unknownRole' | 'roleLock'>, text: PetText): string {
  const lines: string[] = [];
  if (view.roleField.help !== undefined) lines.push(view.roleField.help);
  if (view.unknownRole !== undefined) lines.push(text.unknownRole(view.unknownRole));
  if (view.roleLock !== undefined) lines.push(view.roleLock);
  return lines.join('\n');
}

// ─── 纯函数：写入动作（写入实现由 createPetDeps 给；单测注入假实现） ─────────────────

export interface PetActionDeps {
  /** PUT /config/pet（只发要改的键）。 */
  save(values: Record<string, unknown>): Promise<unknown>;
  /** 写入成功后让配置缓存失效并等重拉完（选中态 / 状态行跟上）。 */
  refresh(): Promise<unknown>;
}

export interface PetRoleActionContext {
  selectedRole: string;
  locked: boolean;
  /** 已有一次角色写入在路上。 */
  busy: boolean;
}

/** 选角色：只读 / 忙 / 与当前相同时不动；写入失败撤掉待定并报错；成功后等配置重拉完再撤待定（选中态直接落到新角色上）。 */
export async function chooseRole(
  context: PetRoleActionContext,
  deps: PetActionDeps & { onPending(id: string | null): void; onError(error: unknown): void },
  id: string,
): Promise<void> {
  if (context.busy || context.locked || id === context.selectedRole) return;
  deps.onPending(id);
  try {
    await deps.save({ [ROLE_KEY]: id });
  } catch (error) {
    deps.onPending(null);
    deps.onError(error);
    return;
  }
  // 重拉失败由配置查询自己显示；这里只管撤掉待定
  await deps.refresh().catch(() => undefined);
  deps.onPending(null);
}

/** 显示桌宠：没有可写的值（已显示 / 被锁）或已在写时不动；失败报错。 */
export async function showPet(
  context: { patch: Record<string, unknown> | undefined; busy: boolean },
  deps: PetActionDeps & { onShowing(on: boolean): void; onError(error: unknown): void },
): Promise<void> {
  if (context.patch === undefined || context.busy) return;
  deps.onShowing(true);
  try {
    await deps.save(context.patch);
  } catch (error) {
    deps.onShowing(false);
    deps.onError(error);
    return;
  }
  await deps.refresh().catch(() => undefined);
  deps.onShowing(false);
}

/** 容器的写入实现：updateConfigNamespace('pet', …) + 调用方给的缓存失效。 */
export function createPetDeps(refresh: () => Promise<unknown>): PetActionDeps {
  return { save: (values) => updateConfigNamespace(PET_NAMESPACE, values), refresh };
}

// ─── 行形态视图（无 hooks 以外的状态；SettingRow 自己接解释面板） ─────────────────

/** 状态行 / 角色行 / 预览行的 data-key。 */
export const PET_ROW_KEYS = { state: 'pet-state', role: ROLE_KEY, preview: 'pet-preview' } as const;

/** 桌宠面板本体（纯 props）：状态行（需要时）+ 角色行。 */
export function PetPanelView(props: PetPanelViewProps) {
  const { text, roles, selectedRole, unknownRole, roleLock, visibility, canShow, roleField, pending, showing, flashKey } = props;
  const busy = pending !== null;
  const ready = roles.status === 'ready';
  // 只读 / 写入中 / 清单没到 / 清单为空（没有可选项）时下拉不可点
  const disabled = roleLock !== undefined || busy || !ready || roles.cards.length === 0;
  const current = roles.cards.find((card) => card.id === selectedRole);
  const options = roles.cards.map((card) => ({ value: card.id, label: roleOptionLabel(card, text) }));
  // 配置里的角色不在清单里：下拉里补一项原样 id，免得 Select 显示空白
  if (unknownRole !== undefined && !options.some((option) => option.value === unknownRole)) options.push({ value: unknownRole, label: unknownRole });
  const rowClass = (key: string): string => `cpm-cfg-row${flashKey === key ? ' cpm-cfg-row-focus' : ''}`;
  const rolesError = roles.status === 'error' ? text.rolesFailed(roles.error ?? '') : undefined;
  return (
    <div className="cpm-cfg-rows cpm-settings-pet" data-visibility={visibility} data-roles={roles.status}>
      {/* 关着时只有紧凑行的「显示桌宠」开关一处表达；已开启但暂时隐藏才出状态行 + 「显示桌宠」 */}
      {visibility === 'hidden' && (
        <SettingRow
          className={`${rowClass(PET_ROW_KEYS.state)} cpm-pet-state`}
          data-key={PET_ROW_KEYS.state}
          status="warn"
          label={text.stateHidden}
          helpTitle={text.stateHidden}
          help={text.intro}
          control={
            canShow ? (
              <Button size="small" type="primary" className="cpm-pet-show" loading={showing} onClick={() => props.onShow()}>
                {text.show}
              </Button>
            ) : null
          }
        />
      )}
      <SettingRow
        className={`${rowClass(PET_ROW_KEYS.role)} cpm-pet-role`}
        data-key={PET_ROW_KEYS.role}
        label={roleField.label}
        helpTitle={roleField.label}
        help={roleHelpText(props, text)}
        helpMeta={roleHelpMeta(current, text)}
        meta={
          <>
            {busy && <LoadingOutlined aria-label={text.saving} />}
            {roleLock !== undefined && (
              <Tooltip title={roleLock}>
                <LockOutlined className="cpm-cfg-lock" aria-label={roleLock} />
              </Tooltip>
            )}
            {unknownRole !== undefined && (
              <Tooltip title={text.unknownRole(unknownRole)}>
                <ExclamationCircleOutlined className="cpm-cfg-warn" aria-label={text.unknownRole(unknownRole)} />
              </Tooltip>
            )}
            {rolesError !== undefined && (
              <span className="cpm-cfg-error" title={rolesError}>
                {rolesError}
              </span>
            )}
          </>
        }
        control={
          <>
            <Select<string>
              size="small"
              className="cpm-pet-role-select"
              style={{ width: ROLE_SELECT_WIDTH }}
              value={selectedRole}
              options={options}
              disabled={disabled}
              loading={roles.status === 'loading' || busy}
              popupMatchSelectWidth={false}
              onChange={(id) => props.onSelectRole(id)}
              aria-label={text.roleGroupLabel}
            />
            {roles.status === 'error' && (
              <Button size="small" className="cpm-pet-roles-retry" onClick={() => props.onRetryRoles()}>
                {text.rolesRetry}
              </Button>
            )}
          </>
        }
      />
    </div>
  );
}

/** 页脚一行：「在浏览器预览」→ 新窗口打开 /pet（桌面客户端里由桌面桥交给系统浏览器）。 */
export function PetPreviewRow({ onPreview }: { onPreview?: () => void } = {}) {
  const text = useMessages().settings.pet;
  const open = onPreview ?? ((): void => void window.open(PET_PREVIEW_URL, '_blank'));
  return (
    <div className="cpm-cfg-rows cpm-settings-pet-foot">
      <SettingRow
        data-key={PET_ROW_KEYS.preview}
        label={text.preview}
        helpTitle={text.preview}
        help={`${text.intro}\n${text.previewHint}`}
        control={
          <Button size="small" className="cpm-pet-preview" icon={<ExportOutlined />} onClick={open}>
            {text.previewOpen}
          </Button>
        }
      />
    </div>
  );
}

// ─── 容器：接 hooks、写入与错误提示 ─────────────────────────────────────────

export interface PetPanelProps {
  /** 深链 ?field=role：高亮角色行（其余字段由分组的紧凑行自己高亮）。 */
  focusField?: string;
}

export function PetPanel({ focusField }: PetPanelProps = {}) {
  const m = useMessages();
  const text = m.settings.pet;
  const queryClient = useQueryClient();
  const config = useConfig(PET_NAMESPACE);
  const index = useQuery({ queryKey: PET_ROLE_INDEX_QUERY_KEY, queryFn: () => fetchPetRoleIndex(), staleTime: ROLE_INDEX_STALE_MS, retry: 1 });
  const [pending, setPending] = useState<string | null>(null);
  const [showing, setShowing] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const flashKey = useFocusFlash(rootRef, focusField, config.data !== undefined);

  if (config.isLoading && config.data === undefined) return <Spin size="small" style={{ display: 'block', margin: '12px auto' }} />;
  if (config.error) return <Alert type="error" showIcon message={m.settings.namespacePanel.loadFailed(PET_NAMESPACE)} description={describeError(config.error)} />;

  const descriptor = config.data;
  // 读失败后点「重新读取」：重拉期间按读取中显示（不让旧的报错停在那儿）
  const indexState: PetRoleIndexState = index.isSuccess
    ? { status: 'ready', roles: index.data }
    : index.isError && !index.isFetching
      ? { status: 'error', error: describeError(index.error) }
      : { status: 'loading' };
  const view = buildPetViewModel({ text, descriptor, index: indexState });
  const deps = createPetDeps(() => queryClient.invalidateQueries({ queryKey: CONFIG_QUERY_ROOT }));
  const selectRole = (id: string): void => {
    const context = { selectedRole: view.selectedRole, locked: view.roleLock !== undefined, busy: pending !== null };
    void chooseRole(context, { ...deps, onPending: setPending, onError: (error) => void message.error(text.saveFailed(describeError(error))) }, id);
  };
  const show = (): void => {
    void showPet({ patch: petShowPatch(descriptor), busy: showing }, { ...deps, onShowing: setShowing, onError: (error) => void message.error(text.showFailed(describeError(error))) });
  };

  return (
    <div ref={rootRef}>
      <PetPanelView {...view} pending={pending} showing={showing} flashKey={flashKey} onSelectRole={selectRole} onShow={show} onRetryRoles={() => void index.refetch()} />
    </div>
  );
}
