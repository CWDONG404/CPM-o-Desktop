/**
 * 前台语音模型的一键配置（预设）：纯函数（无 React；ModelListPane / SavedModelList / ModelEntryEditor 与单测共用）。
 *
 * 起因（10-13 用户 0.2.25 实测，端点级设置的设计说明 §0 / §3）：v4 端点要同时改 WS 地址、协议、
 * TLS、standalone 和一整套配方（无壳、本机参考音频、unit policy 跟随部署、约束解码），手填极易漏——
 * 「把这个变成一份配置……在设置前台模型里提供一个小配置」。
 *
 * - **预设数据本身不在这里**：一条预设 = 一个具体服务商的现成接入口径，属于「本发行带不带」的东西，
 *   住在 ext/voice-presets 扩展点（自带预设在 ext/voice-presets/providers/；2026-12-22 起对外发行同样随包）。
 *   本文件只提供与预设无关的纯函数，预设列表一律经 voicePresets() 读；一条都没有时入口自然消失。
 * - 每个预设 = 一条完整的已保存端点（字段名同 SavedVoiceEndpoint / o5-adapter 运行键名）；显示名与入口文案
 *   由预设自带（VoicePreset.words，六语），不进通用文案包；
 * - 选预设只预填编辑器（presetDraft / applyVoicePreset），不写运行键：用户在编辑器里点「保存并使用」才写；
 * - 列表里已有同地址的条目（sameEndpointUrl，定义在 savedModels：协议 + 主机 + 路径相同，忽略查询串与末尾斜杠）→ 提示「已存在，直接使用」，不重复添加；
 *   直接使用 = existingEntryActivation：只补条目没存的端点级设置 / 配方快照（用户存过的一项不改），连同列表与运行键一次写入。
 */
import {
  SAVED_LIST_KEY,
  activationPayload,
  blankEntry,
  endpointKey,
  isVoiceEntry,
  sameEndpointUrl,
  upsertEntry,
  type SavedEntry,
  type SavedVoiceEndpoint,
} from './savedModels';
import { inferVoiceProvider } from './voiceProviders';
import { voicePresets, type VoicePreset, type VoicePresetFields } from '../../../ext/voice-presets';

export { voicePresets, type VoicePreset, type VoicePresetFields, type VoicePresetWords } from '../../../ext/voice-presets';

/**
 * 预设编号。**开放字符串**，不做联合收窄：发行可以带零到若干条预设（对外发行现已带 MOSS Live），
 * 公共代码不许按 id 分支。保留这个别名只是为了让
 * 「这个 string 是个预设编号」在签名里看得出来。
 */
export type VoicePresetId = string;

export function isVoicePresetId(value: unknown): value is VoicePresetId {
  return typeof value === 'string' && voicePresets().some((preset) => preset.id === value);
}

/** id → 预设（不认识 / 本发行没带预设 → undefined）。 */
export function voicePresetById(id: string | undefined): VoicePreset | undefined {
  return voicePresets().find((preset) => preset.id === id);
}

/** 预设落到条目上的字段（数组 / 对象各复制一份，条目之间不共享引用）。 */
export function presetFields(preset: VoicePreset): VoicePresetFields {
  return {
    provider: preset.provider,
    backendWsUrl: preset.backendWsUrl,
    dialect: preset.dialect,
    tlsInsecureSkipVerify: preset.tlsInsecureSkipVerify,
    standaloneEnabled: preset.standaloneEnabled,
    systemSegments: [...preset.systemSegments],
    systemRefAudioPath: preset.systemRefAudioPath,
    ttsPromptAudioPath: preset.ttsPromptAudioPath,
    unitPolicy: { ...preset.unitPolicy },
    checkpointProfileId: preset.checkpointProfileId,
    decodingPolicy: preset.decodingPolicy,
  };
}

export interface ApplyPresetOptions {
  /** 预设在当前语言的显示名（名称没填时用它）。 */
  label: string;
  /** 各预设在当前语言的显示名：草稿名称还是某个预设填的就换成这个（手填的名字不覆盖）。 */
  presetLabels?: readonly string[];
}

/**
 * 编辑器「从预设填入」：服务商 / 地址 / 协议 / 两项端点设置 / 整套配方全部换成预设的（选中即填，用户还能改）；
 * 名称只在空或还是某个预设的名字时换（手填的不覆盖）；Token / 备注 / id / 时间戳保留；GPT-Live 的模型名 / 音色清掉。
 */
export function applyVoicePreset(draft: SavedVoiceEndpoint, preset: VoicePreset, options: ApplyPresetOptions): SavedVoiceEndpoint {
  const { model: _model, voice: _voice, ...rest } = draft;
  const label = draft.label.trim();
  const keepLabel = label !== '' && !(options.presetLabels ?? []).includes(label);
  return { ...rest, ...presetFields(preset), label: keepLabel ? draft.label : options.label };
}

/** 一键添加：空白草稿 + 预设（编辑器 new 模式的初值）。 */
export function presetDraft(preset: VoicePreset, id: string, now: number, label: string): SavedVoiceEndpoint {
  return applyVoicePreset(blankEntry('voice', id, now) as SavedVoiceEndpoint, preset, { label });
}

/** 同地址判定的口径与「使用中」回退比对统一，定义挪到 savedModels（这里转出，老调用方不用改）。 */
export { endpointKey, sameEndpointUrl };

/** 服务商大类（GPT-Live / MiniCPM-o 5.5）：同一个地址存了 MiniCPM-o 5.5 又存了 GPT-Live 不算重复（isActiveEntry 同口径）。 */
const familyOf = (entry: Pick<SavedVoiceEndpoint, 'provider' | 'backendWsUrl'>): 'gpt-live' | 'o5' => (inferVoiceProvider(entry) === 'gpt-live' ? 'gpt-live' : 'o5');

/** 列表里与草稿同地址、同大类的另一条（编辑器新增时的重复提示；没有 → undefined）。 */
export function duplicateVoiceEntry(entries: readonly SavedEntry[], draft: SavedVoiceEndpoint): SavedVoiceEndpoint | undefined {
  if (draft.backendWsUrl.trim() === '') return undefined;
  const family = familyOf(draft);
  return entries.find((entry): entry is SavedVoiceEndpoint => isVoiceEntry(entry) && entry.id !== draft.id && familyOf(entry) === family && sameEndpointUrl(entry.backendWsUrl, draft.backendWsUrl));
}

/** 列表里已有的、与预设同地址的条目（一键添加时提示「已存在，直接使用」；没有 → undefined）。 */
export function entryForPreset(entries: readonly SavedEntry[], preset: VoicePreset): SavedVoiceEndpoint | undefined {
  return duplicateVoiceEntry(entries, { id: '', label: '', provider: preset.provider, backendWsUrl: preset.backendWsUrl, createdAt: 0, updatedAt: 0 });
}

/**
 * 已存在的同地址条目按预设补齐：只补条目没存的项（协议、两项端点设置、两个音频、壳、unit policy、解码策略），存过的一项不改；
 * profile 不补（没钉 = 跟随部署，与预设的空串同义）。0.2.25 手填的 v4 条目缺这些，「直接使用」时补上才不沿用 v3 配方留下的运行键。
 */
export function completeFromPreset(entry: SavedVoiceEndpoint, preset: VoicePreset): SavedVoiceEndpoint {
  const fields = presetFields(preset);
  const out: SavedVoiceEndpoint = { ...entry };
  const keys = ['dialect', 'tlsInsecureSkipVerify', 'standaloneEnabled', 'systemRefAudioPath', 'ttsPromptAudioPath', 'systemSegments', 'unitPolicy', 'decodingPolicy'] as const;
  for (const key of keys) {
    const current = entry[key];
    const missing = current === undefined || (typeof current === 'string' && current.trim() === '');
    const value = fields[key];
    // 预设自己就是空串的项（非 MiniCPM-o 5.5 服务商的两个音频等）没有东西可补：补了也是「没存」，只会让每次「直接使用」都白写一遍列表
    if (typeof value === 'string' && value.trim() === '') continue;
    if (missing && value !== undefined) (out as unknown as Record<string, unknown>)[key] = value;
  }
  return out;
}

/** 「已存在，直接使用」：按预设补齐后的条目与有没有变化（有变化才要写回列表；写回走 savedListWrite 的按 id 合并）。 */
export function existingEntryPlan(existing: SavedVoiceEndpoint, preset: VoicePreset, now: number): { entry: SavedVoiceEndpoint; changed: boolean } {
  const completed = completeFromPreset(existing, preset);
  const changed = JSON.stringify(completed) !== JSON.stringify(existing);
  return { entry: changed ? { ...completed, updatedAt: now } : existing, changed };
}

/**
 * 「已存在，直接使用」一次写入的值：条目按预设补齐后（有变化才）连同列表写回，再带上它的「使用」载荷。
 * now 盖在补齐过的条目 updatedAt 上；调用方再过 writableActivation。
 */
export function existingEntryActivation(entries: readonly SavedEntry[], existing: SavedVoiceEndpoint, preset: VoicePreset, now: number): { entry: SavedVoiceEndpoint; values: Record<string, unknown> } {
  const { entry, changed } = existingEntryPlan(existing, preset, now);
  return {
    entry,
    values: { ...(changed ? { [SAVED_LIST_KEY.voice]: upsertEntry(entries, entry) } : {}), ...activationPayload('voice', entry) },
  };
}
