/**
 * 自动化页「唤醒与人脸」引擎状态卡的纯函数模型（无 React；pages/RulePerception 与 test/perception-status-card 共用）。
 *
 * 用户反馈（0.2.58）：卡上唤醒词显示「运行中」，以为在听，喊「小助手」没反应——其实会话外喊名字要桌宠开着
 * 「喊名字开始对话」（pet.wakeToTalk，默认关），并且桌宠此刻武装上了（显示着、没有进行中的对话、麦克风开得了，
 * docs/desktop-pet.md §11）。所以这里把三件事分开：
 * - 引擎三态：已就绪（模型加载好，可以接声音）/ 已降级 / 已关闭——「已就绪」不代表有人在听；
 * - 「喊名字开始对话」区块：开关 + 此刻有没有在听（GET /perception/status 的 wakeFeed.armed，服务端 perception-feed 的事实）；
 * - 模型来源：桌面版随应用自带（不给下载命令），源码运行缺模型才给开发者下载命令。
 * 文案不在这里：只出状态码，界面按 m.automation.perception 渲染。
 */

/** 与 @cpmo/protocol PerceptionEngineStatus 对齐（admin-web 类型独立维护）。 */
export interface PerceptionEngineStatusView {
  enabled: boolean;
  modelsPresent: boolean;
  missingModels: string[];
  running: boolean;
  detail?: string;
}

/** 与 @cpmo/protocol PerceptionStatus 对齐；wakeFeed 老服务端没有。 */
export interface PerceptionStatusView {
  kws: PerceptionEngineStatusView;
  face: PerceptionEngineStatusView;
  galleryCount: number;
  wakeFeed?: { armed: boolean };
}

/**
 * 引擎状态（标签）：ready = 在跑（已就绪）；degraded = 开着但没跑起来；off = 配置关闭；
 * unavailable = 桌面版的人脸触发——人脸模型因许可不随应用提供，缺模型是常态，不按「降级」报警。
 */
export type EngineTone = 'ready' | 'degraded' | 'off' | 'unavailable';

export function engineTone(engine: 'kws' | 'face', status: Pick<PerceptionEngineStatusView, 'running' | 'enabled' | 'modelsPresent'>, desktop: boolean): EngineTone {
  if (status.running) return 'ready';
  if (!status.enabled) return 'off';
  return desktop && engine === 'face' && !status.modelsPresent ? 'unavailable' : 'degraded';
}

/**
 * 引擎行下面那句说明：
 * - bundled：桌面版、唤醒词模型齐全——说明模型随应用自带（用户以为要自己下载）；人脸没有这句（人脸模型不随包）；
 * - missingDev：源码运行缺模型——给开发者下载命令；
 * - missingDesktop：桌面版缺模型——唤醒词说重启补齐 / 重装，人脸说因许可不随包；都不给下载命令；
 * - turnOn：配置关着——指去本页设置打开；
 * - failed：模型齐全但没跑起来——带上原因（服务端原文，诊断用）；
 * - none：不出说明。
 */
export type EngineNote =
  | { kind: 'none' }
  | { kind: 'bundled' }
  | { kind: 'turnOn' }
  | { kind: 'missingDev'; missing: string[] }
  | { kind: 'missingDesktop'; missing: string[] }
  | { kind: 'failed'; detail: string };

export function engineNote(engine: 'kws' | 'face', status: PerceptionEngineStatusView, desktop: boolean): EngineNote {
  if (!status.modelsPresent) {
    return desktop ? { kind: 'missingDesktop', missing: status.missingModels } : { kind: 'missingDev', missing: status.missingModels };
  }
  if (!status.enabled) return { kind: 'turnOn' };
  if (!status.running) return status.detail !== undefined && status.detail !== '' ? { kind: 'failed', detail: status.detail } : { kind: 'none' };
  return desktop && engine === 'kws' ? { kind: 'bundled' } : { kind: 'none' };
}

/**
 * 「喊名字开始对话」此刻的状态（优先级自上而下）：
 * - off：开关关着——会话外喊唤醒词什么都不会发生（默认）；
 * - kwsNotRunning：开着，但唤醒词引擎没在跑（关了 / 降级）——喊了也叫不醒；
 * - listening：服务端说此刻有一路在喂（桌宠武装上了；浏览器里开着 /pet 预览也算）；
 * - petHidden：开着，但按配置桌宠没显示（pet.enabled=false 或 pinMode=hidden）；
 * - notListening：开着、桌宠该显示，但没有在听（有进行中的对话 / 没有麦克风权限 / 浏览器里没有桌宠窗口……）；
 * - unknown：开着，老服务端不报有没有在听——只讲条件，不下结论。
 */
export type WakeTalkState = 'off' | 'kwsNotRunning' | 'listening' | 'petHidden' | 'notListening' | 'unknown';

export interface WakeTalkInputs {
  /** pet.wakeToTalk。 */
  wakeToTalk: boolean;
  /** 唤醒词引擎在跑。 */
  kwsRunning: boolean;
  /** 按配置桌宠该显示（pet.enabled 且 pinMode≠hidden）。 */
  petVisible: boolean;
  /** 服务端会话外感知通道此刻有没有一路在喂（undefined = 老服务端不报）。 */
  armed: boolean | undefined;
}

export function wakeTalkState(inputs: WakeTalkInputs): WakeTalkState {
  if (!inputs.wakeToTalk) return 'off';
  if (!inputs.kwsRunning) return 'kwsNotRunning';
  if (inputs.armed === true) return 'listening';
  if (!inputs.petVisible) return 'petHidden';
  return inputs.armed === false ? 'notListening' : 'unknown';
}

/** 状态点的色调：listening 绿；off 中性灰；开着却没在听 / 叫不醒 琥珀；不知道 中性。 */
export type WakeTalkTone = 'ok' | 'neutral' | 'warning';

export function wakeTalkTone(state: WakeTalkState): WakeTalkTone {
  if (state === 'listening') return 'ok';
  if (state === 'off' || state === 'unknown') return 'neutral';
  return 'warning';
}

/** 开着但没在听时要不要补条件说明（什么时候才听）。 */
export function wakeTalkShowsConditions(state: WakeTalkState): boolean {
  return state === 'notListening' || state === 'unknown';
}

/** 配置描述里读一个字段的值（缺席 = undefined）。 */
export function fieldValue(descriptor: { fields: ReadonlyArray<{ key: string; value?: unknown }> } | undefined, key: string): unknown {
  return descriptor?.fields.find((field) => field.key === key)?.value;
}

/** perception.keywords → 去空白、去重后的唤醒词（不是字符串数组时为空）。 */
export function readKeywords(descriptor: { fields: ReadonlyArray<{ key: string; value?: unknown }> } | undefined): string[] {
  const value = fieldValue(descriptor, 'keywords');
  if (!Array.isArray(value)) return [];
  const words = value.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter((item) => item !== '');
  return [...new Set(words)];
}
