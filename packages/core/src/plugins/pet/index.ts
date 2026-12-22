/**
 * pet 插件 —— 桌宠（Desktop Pet）偏好（纯配置面，不带运行时逻辑）。唯一契约：docs/desktop-pet.md（§2 配置、§3 握手行）。
 *
 * - 配置 namespace 'pet'（键名 / 默认值 / 取值范围逐项照契约 §2 的表）：
 *   - enabled = 显示桌宠（默认 true）；关掉 = 壳关闭桌宠窗口（主面板若被隐藏则自动显示）；
 *   - role = 角色包 id（缺省留空 = 用清单里的默认角色）：只校验形状（≤64 字符）。内置角色清单是前端静态资源
 *     （apps/admin-web/public/pet/role-packages/index.json，标 `default: true` 的那条即默认角色），
 *     未知 id 由桌宠页运行时回落默认角色并告警，这里不剔除；
 *   - scale / uiScale / animationStrength / followRange / bubbleSeconds = 有界整数；pinMode / mouseScheme = 枚举；
 *     followMouse / reduceMotion / startWithMainHidden / allWorkspaces / wakeToTalk = 开关；
 *   - wakeToTalk = 喊名字开始对话（默认 false）：桌宠可见、此刻没有语音会话时，桌宠页开一路裸采集麦克风经 /ws/perception 只喂唤醒词引擎，
 *     听到唤醒词（复用 perception.keywords，不另设词表）就开始一次会话（契约 §11）；
 *   - mode = 桌宠模式（默认 duplex）：duplex = 语音对话（原有行为）；cua = 只做电脑操作——点一下说一句桌面指令，
 *     cua 插件规划并由本机辅助进程执行，不出声，只用短气泡显示每步进度（路线 asr / o5 由 cua.route 定，见 protocol/cua.ts）；
 * - 消费方：
 *   - 桌面入口（admin-server desktop.ts 的 PetAnnouncer）按结构读 shellState() 的四个值，经 stdout
 *     `[cpm-harness:pet] {"enabled":…,"pinMode":…,"startWithMainHidden":…,"allWorkspaces":…}` 通知壳：建 / 关 / 隐藏桌宠窗口、
 *     启动时主窗口要不要先不显示、桌宠窗口跟不跟随所有虚拟桌面（壳只认这四个键，其余偏好都由桌宠页自己读）；
 *   - 桌宠页（admin-web pet.html）与设置页「桌宠」分组经 /api/v1/config/pet 读写全部偏好；
 * - 与其他配置同口径：配置文件 > 设置页 > 默认；配置文件写了哪个键，设置页那一项只读；老配置文件没有 pet 段 = 全部默认（桌宠开启）；
 * - 非法值一律回落默认、不做夹紧：配置文件里的由配置中心通用校验剔除并告警（[config-file] 忽略 …），设置页 / API 写入直接拒绝（400）；
 *   配置中心（DB）里的非法值（手改库、日后收窄取值范围留下的旧值）注册前删行回落默认并告警（tidyStoredPet）——
 *   否则 zod 校验会让整个配置面解析失败；
 * - 默认值换新的老库迁移：scale 默认 140 → 100（2026-12，用户要求「桌宠默认大小 100%」），从没改过的旧默认种子行
 *   由 migratePetScaleDefault 换成 100，用户改过的不动。
 * - 角色缺省留空（= 未配置）：具体用哪个角色由角色包清单 index.json 里标了 `default: true` 的那条决定，
 *   都没标就用清单第一条。这样同一套代码在不同发行里各自落到自己清单的默认角色上。
 */
import { Context } from 'cordis';
import { z } from 'zod';
import { CONFIG_INITIAL_VERSION } from '../../constants';
import type { ConfigService } from '../../services/config';
import { ConfigurablePlugin, defineConfigSpec } from '../../services/configurable';

/** 配置 namespace（admin-server 桌宠行 / 前端按它读写；admin-server desktop.ts 另有同名常量，不 import 本包）。 */
export const PET_NAMESPACE = 'pet';

/**
 * 窗口层级词表：始终置顶 / 普通层级（可被别的窗口盖住）/ 暂时隐藏。
 * 壳按它定桌宠窗口的 always_on_top 与显隐；admin-server desktop.ts 的 SHELL_PET_PIN_MODES 与之逐项一致。
 */
export const PET_PIN_MODES = ['always_on_top', 'desktop', 'hidden'] as const;
export type PetPinMode = (typeof PET_PIN_MODES)[number];
export const DEFAULT_PET_PIN_MODE: PetPinMode = 'always_on_top';

/**
 * 鼠标交互方案（沿用原桌宠的三种，契约 §1）：
 * - left_start_right_menu：左键开始会话；会话中左键 = 说话时打断；右键 = 菜单（默认）；
 * - left_start_right_stop：左键开始；会话中右键 = 结束会话（无会话时右键仍弹菜单，保证设置入口）；
 * - left_toggle_right_menu：左键开始 / 再按结束；右键 = 菜单。
 */
export const PET_MOUSE_SCHEMES = ['left_start_right_menu', 'left_start_right_stop', 'left_toggle_right_menu'] as const;
export type PetMouseScheme = (typeof PET_MOUSE_SCHEMES)[number];
export const DEFAULT_PET_MOUSE_SCHEME: PetMouseScheme = 'left_start_right_menu';

/**
 * 桌宠模式：
 * - duplex：语音对话（默认，原有行为：开交互会话，有口播）；
 * - cua：只做电脑操作——说一句桌面指令，后台模型规划、本机辅助进程执行，没有声音输出，只出短气泡（每步开始 / 完成 / 失败）。
 * 只由桌宠页读（壳不认这个键）；切换时进行中的对话 / 指令先结束。
 */
export const PET_MODES = ['duplex', 'cua'] as const;
export type PetMode = (typeof PET_MODES)[number];
export const DEFAULT_PET_MODE: PetMode = 'duplex';

/**
 * 角色缺省留空 = 未配置：实际角色由角色包清单（public/pet/role-packages/index.json）里
 * 标了 `default: true` 的那条决定，都没标就用清单第一条。不在这里写死任何角色 id。
 */
export const DEFAULT_PET_ROLE = '';
/** 角色包 id 最长字符数。 */
export const PET_ROLE_MAX_LENGTH = 64;

/**
 * 角色大小（%）：基准 100 = 420×700 窗口、角色高 400（= 壳建窗时的初始尺寸，desktop/src-tauri/src/pet.rs BASE_SIZE）。
 * 默认 100（2026-12 起；此前沿用原桌宠的 140，老库里从没改过的 140 种子行由 migratePetScaleDefault 换新）。
 */
export const PET_SCALE_MIN = 50;
export const PET_SCALE_MAX = 300;
export const DEFAULT_PET_SCALE = 100;
/** 上一版默认值（迁移只认等于它的 version=1 种子行；下次再改默认值时把它换成「上一版默认」）。 */
export const LEGACY_PET_SCALE_DEFAULT = 140;

/** 气泡 / 按钮等界面缩放（%）。 */
export const PET_UI_SCALE_MIN = 70;
export const PET_UI_SCALE_MAX = 160;
export const DEFAULT_PET_UI_SCALE = 100;

/** 状态动画幅度。 */
const ANIMATION_STRENGTH_MIN = 0;
const ANIMATION_STRENGTH_MAX = 100;
const DEFAULT_ANIMATION_STRENGTH = 70;
/** 视线跟随范围（px），≥1500 视为全屏（由桌宠页解释）。 */
const FOLLOW_RANGE_MIN = 100;
const FOLLOW_RANGE_MAX = 3000;
const DEFAULT_FOLLOW_RANGE = 500;
/** 回合结束后气泡保留秒数。 */
const BUBBLE_SECONDS_MIN = 2;
const BUBBLE_SECONDS_MAX = 60;
const DEFAULT_BUBBLE_SECONDS = 8;

export function isPetPinMode(value: unknown): value is PetPinMode {
  return typeof value === 'string' && (PET_PIN_MODES as readonly string[]).includes(value);
}

export function isPetMouseScheme(value: unknown): value is PetMouseScheme {
  return typeof value === 'string' && (PET_MOUSE_SCHEMES as readonly string[]).includes(value);
}

export function isPetMode(value: unknown): value is PetMode {
  return typeof value === 'string' && (PET_MODES as readonly string[]).includes(value);
}

/** 壳要的四个值（契约 §3：pet 行的内容，键序 enabled, pinMode, startWithMainHidden, allWorkspaces）。 */
export interface PetShellState {
  enabled: boolean;
  pinMode: PetPinMode;
  startWithMainHidden: boolean;
  /** 跟随所有虚拟桌面（macOS Space）与全屏 App 旁边显示；false = 只待在当前桌面。 */
  allWorkspaces: boolean;
}

export const petConfigSpec = defineConfigSpec({
  namespace: PET_NAMESPACE,
  label: '桌宠',
  description:
    '桌面上的小角色：点一下就能开始语音对话，右键菜单可切换角色、大小、置顶与主面板显隐，按住可拖动。' +
    '只在桌面客户端里显示；浏览器里可打开 /pet 预览。',
  // 键序即设置页 / 配置参考的字段顺序（照契约 §2 的表）
  schema: z.object({
    // 自带 enabled（不用基类缺省的「插件级开关」文案）：关掉 = 收起桌宠窗口
    enabled: z.boolean(),
    // 留空 = 未配置（按清单默认角色走），所以不设下限
    role: z.string().max(PET_ROLE_MAX_LENGTH),
    // 数值一律有界整数：越界 / 非整数由配置中心通用校验剔除并告警（回落默认），不夹紧
    scale: z.number().int().min(PET_SCALE_MIN).max(PET_SCALE_MAX),
    uiScale: z.number().int().min(PET_UI_SCALE_MIN).max(PET_UI_SCALE_MAX),
    pinMode: z.enum(PET_PIN_MODES),
    mouseScheme: z.enum(PET_MOUSE_SCHEMES),
    animationStrength: z.number().int().min(ANIMATION_STRENGTH_MIN).max(ANIMATION_STRENGTH_MAX),
    followMouse: z.boolean(),
    followRange: z.number().int().min(FOLLOW_RANGE_MIN).max(FOLLOW_RANGE_MAX),
    bubbleSeconds: z.number().int().min(BUBBLE_SECONDS_MIN).max(BUBBLE_SECONDS_MAX),
    reduceMotion: z.boolean(),
    startWithMainHidden: z.boolean(),
    allWorkspaces: z.boolean(),
    wakeToTalk: z.boolean(),
    mode: z.enum(PET_MODES),
  }),
  defaults: {
    // 默认开启（契约 §2）。10-08 曾临时改 false 等真机验证，10-12 恢复；老库里那段时间落下的 false 种子行
    // 由 RETIRED_CONFIG_VALUES（services/configurable.ts）按 seedOnly 清掉再补种，用户自己关掉的不动
    enabled: true,
    role: DEFAULT_PET_ROLE,
    scale: DEFAULT_PET_SCALE,
    uiScale: DEFAULT_PET_UI_SCALE,
    pinMode: DEFAULT_PET_PIN_MODE,
    mouseScheme: DEFAULT_PET_MOUSE_SCHEME,
    animationStrength: DEFAULT_ANIMATION_STRENGTH,
    followMouse: true,
    followRange: DEFAULT_FOLLOW_RANGE,
    bubbleSeconds: DEFAULT_BUBBLE_SECONDS,
    reduceMotion: false,
    startWithMainHidden: false,
    allWorkspaces: true,
    // 默认关：开着时桌宠待机也一直占着麦克风（系统麦克风指示灯常亮），由用户自己决定要不要
    wakeToTalk: false,
    mode: DEFAULT_PET_MODE,
  },
  // role 留空 = 未配置（照模板落盘的空串不遮住设置页里选的角色），同 o5-adapter.backendWsUrl 口径
  blankMeansUnset: ['role'],
  uiHints: {
    enabled: {
      label: '显示桌宠',
      help:
        '在桌面上显示一个可以点按对话的小角色（默认开启，只在桌面客户端里显示；浏览器里可打开 /pet 预览）。' +
        '关闭即收起桌宠窗口；主面板被隐藏时会自动显示出来。',
      tier: 'common',
    },
    role: {
      label: '角色',
      help:
        '桌宠用哪个角色包（填角色 id）。留空＝用角色清单里的默认角色；在设置页「桌宠」分组顶部的角色卡里点选即可；' +
        '填了不存在的 id 时桌宠按默认角色显示并告警。从桌宠右键菜单「角色」里切换时，进行中的对话会先结束。',
      tier: 'common',
    },
    scale: {
      label: '角色大小',
      help:
        `按百分比计，${PET_SCALE_MIN}–${PET_SCALE_MAX} 的整数，默认 ${DEFAULT_PET_SCALE}；100 时窗口 420×700、角色高 400 像素。` +
        '桌宠右键菜单「大小」里的小 / 中 / 大 / 特大分别是 70 / 100 / 140 / 200。超出范围或不是整数的值不生效（按默认）。',
      tier: 'common',
    },
    uiScale: {
      label: '界面缩放',
      help: `对话气泡、按钮等桌宠界面的缩放，按百分比计，${PET_UI_SCALE_MIN}–${PET_UI_SCALE_MAX} 的整数，默认 ${DEFAULT_PET_UI_SCALE}。`,
      tier: 'advanced',
    },
    pinMode: {
      label: '窗口层级',
      help:
        'always_on_top＝始终置顶（默认）：浮在所有窗口之上；desktop＝普通层级：可以被别的窗口盖住；' +
        'hidden＝暂时隐藏桌宠，从主面板菜单「窗口 › 显示桌宠」或在这里改回即可再显示。',
      tier: 'common',
    },
    mouseScheme: {
      label: '鼠标操作',
      help:
        'left_start_right_menu＝左键开始对话，对话中趁它说话时再点左键打断，右键弹菜单（默认）；' +
        'left_start_right_stop＝左键开始对话，对话中右键直接结束（没有对话时右键照常弹菜单）；' +
        'left_toggle_right_menu＝左键开始对话、再点一次结束，右键弹菜单。三种方案都可以按住角色拖动位置。',
      tier: 'advanced',
    },
    animationStrength: {
      label: '动画幅度',
      help: `角色在聆听、思考、说话等状态下的动作幅度，${ANIMATION_STRENGTH_MIN}–${ANIMATION_STRENGTH_MAX} 的整数，默认 ${DEFAULT_ANIMATION_STRENGTH}；越小动作越轻。`,
      tier: 'advanced',
    },
    followMouse: {
      label: '视线跟随鼠标',
      help: '角色的视线跟着鼠标转动（默认开启）。',
      tier: 'advanced',
    },
    followRange: {
      label: '跟随范围',
      help: `鼠标离角色多远以内视线才跟随（像素），${FOLLOW_RANGE_MIN}–${FOLLOW_RANGE_MAX} 的整数，默认 ${DEFAULT_FOLLOW_RANGE}；1500 及以上视为整个屏幕。`,
      tier: 'advanced',
    },
    bubbleSeconds: {
      label: '气泡停留时长',
      help: `一轮对话结束后，对话气泡保留多少秒再收起，${BUBBLE_SECONDS_MIN}–${BUBBLE_SECONDS_MAX} 的整数，默认 ${DEFAULT_BUBBLE_SECONDS}。`,
      tier: 'advanced',
    },
    reduceMotion: {
      label: '减少动态效果',
      help: '开启后角色动作与气泡过渡尽量减到最少（默认关闭）；系统设置里开了「减少动态效果」时同样生效。',
      tier: 'advanced',
    },
    startWithMainHidden: {
      label: '启动时只显示桌宠',
      help:
        '打开应用时不显示主面板，只显示桌宠（默认关闭）；需要时点 Dock / 任务栏里的应用图标或桌宠右键菜单「显示主面板」。' +
        '桌宠关闭或被隐藏时主面板照常显示。',
      tier: 'common',
    },
    allWorkspaces: {
      label: '跟随所有桌面和显示器',
      help:
        '开启时桌宠出现在每个虚拟桌面（Space）和全屏 App 旁边（默认开启）；关闭时只待在当前桌面。' +
        '仅在 macOS 桌面客户端里生效，浏览器预览不受影响。',
      tier: 'common',
    },
    wakeToTalk: {
      label: '喊名字开始对话',
      help:
        '开启后，桌宠显示着、又没有在进行的语音对话时，喊一声唤醒词就开始对话，不用点桌宠（默认关闭）。' +
        '唤醒词用「唤醒与人脸检测」里的唤醒词列表（perception.keywords，默认「小助手」），那里的唤醒词开关也要开着。' +
        '开着时桌宠会一直占用麦克风等你叫它，系统的麦克风指示灯常亮；声音只在本机识别唤醒词，不录音、不发给语音模型。',
      tier: 'common',
    },
    mode: {
      label: '桌宠模式',
      help:
        'duplex＝语音对话（默认）：点桌宠开始和它语音对话；' +
        'cua＝指令操作：点一下说一句（或键入一句）电脑操作指令（如打开某个应用、在页面上点选），由「指令操作」（cua）规划并在本机执行，' +
        '屏幕上显示光标、圈选与标注，不出声，只用短气泡显示每一类动作的进度与结果，再点一下停止聆听。也可在桌宠右键菜单「模式」里切换，进行中的对话会先结束。',
      tier: 'common',
    },
  },
});

type Warn = (message: string) => void;

// eslint-disable-next-line no-console
const defaultWarn: Warn = (message) => console.warn(message);

/**
 * 注册前整理配置中心（DB）里的 pet 行（apply 里、构造 PetSettings 之前调用；删掉的行随后由基类按当前默认值补种）：
 * 逐键按 schema 校验，不合法的（手改库、日后收窄取值范围留下的旧值）删行回落默认并告警一行——否则 zod 校验会让整个配置面解析失败
 * （ctx.pet 的每个 getter 都会抛）。与配置文件层同口径：越界 / 非法一律回落默认，不夹紧。
 * 配置文件层的非法值不归这里管（启动时由配置中心通用校验剔除并告警，文件优先规则不变）。任何异常吞掉——不拦启动。
 */
export function tidyStoredPet(service: ConfigService, warn: Warn = defaultWarn): void {
  try {
    const shape = petConfigSpec.schema.shape;
    const defaults = petConfigSpec.defaults as Record<string, unknown>;
    for (const [key, field] of Object.entries(shape) as Array<[string, z.ZodTypeAny]>) {
      if (!service.hasDb(PET_NAMESPACE, key)) continue;
      const value = service.getDb(PET_NAMESPACE, key);
      if (field.safeParse(value).success) continue;
      if (service.deleteDbKey(PET_NAMESPACE, key)) {
        warn(`[pet] 配置中心里的 ${PET_NAMESPACE}.${key}=${JSON.stringify(value)} 不是有效取值，已回落默认 ${JSON.stringify(defaults[key])}`);
      }
    }
  } catch (error) {
    warn(`[pet] 整理桌宠配置失败（已跳过，不影响启动）：${String(error instanceof Error ? error.message : error)}`);
  }
}

/**
 * scale 默认值 140 → 100 的老库迁移（PetSettings 构造时、seedDefaults 之后调用；每次启动都跑，按条件幂等；异常吞掉不拦启动）。
 * 只换「从没改过的种子行」：配置中心（DB）里 scale 是 version=1 **且**值等于旧默认 140（seedDefaults 落的旧默认），两个条件缺一不可
 * （version>1 = 设置页 / 桌宠右键菜单「大小」/ API 写过，哪怕又改回 140 也算用户的值；version=1 但值不是 140 = 插件装载前被脚本写入，
 * 同样算用户的值）；配置文件写了 scale 的不动（文件优先于 DB，库里那行被遮住；文件值由文件自己管）。
 * 换法 = ConfigService.migrateValue：旧值按原版本号补记进配置历史，再写新值（version 2、记历史、广播）——设置页「历史」两条都看得到，
 * 想退回在设置页或桌宠右键菜单「大小 › 大」改回即可；之后用户改回 140（version 3）、或新库按新默认种下的 100（version 1），都不再满足条件。
 * 返回是否换了。
 */
export function migratePetScaleDefault(service: ConfigService, log: Warn): boolean {
  try {
    if (service.hasFile(PET_NAMESPACE, 'scale')) return false;
    if (service.dbVersion(PET_NAMESPACE, 'scale') !== CONFIG_INITIAL_VERSION) return false;
    if (service.getDb(PET_NAMESPACE, 'scale') !== LEGACY_PET_SCALE_DEFAULT) return false;
    const version = service.migrateValue(PET_NAMESPACE, 'scale', DEFAULT_PET_SCALE);
    log(
      `[config] pet.scale：从没改过的旧默认 ${LEGACY_PET_SCALE_DEFAULT} 按新默认改为 ${DEFAULT_PET_SCALE}` +
        `（桌宠默认大小 100%，版本 ${CONFIG_INITIAL_VERSION} → ${version}；旧值留在配置历史，设置页或桌宠右键菜单「大小」可改回）`,
    );
    return true;
  } catch (error) {
    log(`[config] 桌宠默认大小迁移失败（已跳过，不影响启动）：${String(error instanceof Error ? error.message : error)}`);
    return false;
  }
}

export class PetSettings extends ConfigurablePlugin<typeof petConfigSpec.schema> {
  constructor(ctx: Context) {
    super(ctx, petConfigSpec);
    // eslint-disable-next-line no-console
    migratePetScaleDefault(ctx.configCenter, (message) => console.info(message));
  }

  /** 角色包 id（未知 id 不在这里回落：由桌宠页按内置清单回落默认角色并告警）。 */
  get role(): string {
    return this.config.role;
  }

  /** 角色大小（%，50–300）。 */
  get scale(): number {
    return this.config.scale;
  }

  /** 界面缩放（%，70–160）。 */
  get uiScale(): number {
    return this.config.uiScale;
  }

  get pinMode(): PetPinMode {
    return this.config.pinMode;
  }

  get mouseScheme(): PetMouseScheme {
    return this.config.mouseScheme;
  }

  /** 状态动画幅度（0–100）。 */
  get animationStrength(): number {
    return this.config.animationStrength;
  }

  get followMouse(): boolean {
    return this.config.followMouse;
  }

  /** 视线跟随范围（px，100–3000；≥1500 视为全屏）。 */
  get followRange(): number {
    return this.config.followRange;
  }

  /** 回合结束后气泡保留秒数（2–60）。 */
  get bubbleSeconds(): number {
    return this.config.bubbleSeconds;
  }

  get reduceMotion(): boolean {
    return this.config.reduceMotion;
  }

  get startWithMainHidden(): boolean {
    return this.config.startWithMainHidden;
  }

  /** 跟随所有虚拟桌面（macOS Space）与全屏 App 旁边显示（默认 true；壳按它设桌宠窗口的 collectionBehavior）。 */
  get allWorkspaces(): boolean {
    return this.config.allWorkspaces;
  }

  /** 喊名字开始对话（默认 false；只由桌宠页读，壳不认这个键，契约 §11）。 */
  get wakeToTalk(): boolean {
    return this.config.wakeToTalk;
  }

  /** 桌宠模式（默认 duplex；只由桌宠页读，壳不认这个键）。 */
  get mode(): PetMode {
    return this.config.mode;
  }

  /**
   * 壳要的四个值（契约 §3）：admin-server desktop.ts 的 PetAnnouncer 按结构读它打 pet 行。
   * 原样给出、不按 enabled 折算——enabled=false 时壳关窗口，pinMode / startWithMainHidden / allWorkspaces 由壳自己按 enabled 判断。
   */
  shellState(): PetShellState {
    return {
      enabled: this.enabled,
      pinMode: this.pinMode,
      startWithMainHidden: this.startWithMainHidden,
      allWorkspaces: this.allWorkspaces,
    };
  }
}

declare module 'cordis' {
  interface Context {
    pet: PetSettings;
  }
}

export const name = 'pet';
export const inject = {
  configCenter: { required: true },
  configRegistry: { required: true },
};

export function apply(ctx: Context): void {
  tidyStoredPet(ctx.configCenter);
  ctx.provide('pet', new PetSettings(ctx));
}
