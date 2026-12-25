/**
 * asr 配置面（namespace 'asr'）与旧配置兼容。
 *
 * 转写方式开关 provider：local = 本机自启（默认）/ remote = 配置的外部服务（原有三档外加 custom-http 自定义 HTTP，均挪到 remoteProvider）。
 * 两套字段在设置页按 provider 联动显示（uiHint.visibleWhen）。enabled 默认 true（2026-10 起）：本机方式开着而模型缺失时
 * 启动后在后台自动下载（SenseVoice 约 228MB / 内存 ≤8GB 的机器 Paraformer 约 78MB），音频不出本机；用户在设置页关掉的保持关。
 *
 * 旧配置兼容：
 * - 旧版 asr.provider 存的是外部协议（openai-compatible / dashscope / dashscope-ws），见 migrateLegacyAsrConfig；
 * - 旧版 enabled 默认 false：从没改过的种子行按新默认换成 true（只在转写方式是本机时），见 migrateAsrDefaultOn。
 */
import { z } from 'zod';
import {
  ASR_LOCAL_LANGUAGES,
  ASR_LOCAL_MODEL_CHOICES,
  ASR_PROVIDERS,
  ASR_REMOTE_PROVIDERS,
  type AsrLocalLanguage,
  type AsrLocalModelChoice,
  type AsrProvider,
  type AsrRemoteProvider,
} from '@cpmo/protocol';
import { CONFIG_INITIAL_VERSION } from '../../constants';
import type { ConfigService } from '../../services/config';
import { defineConfigSpec } from '../../services/configurable';
import { DEFAULT_HOTWORD_CORRECTIONS, HOTWORD_MAX_ENTRIES, hotwordRegexError, type HotwordCorrection } from './hotwords';

export const ASR_NAMESPACE = 'asr';
const DEFAULT_ASR_MODEL = 'whisper-1';
/** 默认空闲 5 分钟释放本机模型。 */
export const ASR_DEFAULT_IDLE_MINUTES = 5;
/** 默认 2 个解码线程（实测延迟与突发占核的平衡点）。 */
export const ASR_DEFAULT_THREADS = 2;

const LOCAL = { key: 'provider', equals: ['local'] } as const;

/** 专有名词纠错的一项：{from, to}，正则另加 regex: true（编译不过 / 能匹配空串的拒收）。 */
const hotwordCorrectionSchema = z
  .object({
    from: z.string().trim().min(1).max(200),
    to: z.string().max(200),
    regex: z.boolean().optional(),
  })
  .superRefine((entry, ctx) => {
    if (entry.regex !== true) return;
    const error = hotwordRegexError(entry.from);
    if (error !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `正则不可用（${entry.from}）：${error}` });
  });
const REMOTE = { key: 'provider', equals: ['remote'] } as const;

export const asrConfigSpec = defineConfigSpec({
  namespace: ASR_NAMESPACE,
  label: '语音转写（ASR）',
  description:
    '用户语音段收段后异步转写回填 utterances.text：本机自启（sherpa-onnx 离线模型，默认，首次启用时下载模型）或配置的外部服务（OpenAI-compatible / 阿里云 DashScope / 自定义 HTTP）。',
  schema: z.object({
    // 显式声明 enabled（默认 true；带自己的说明文案，不用基类自动补齐的那份）
    enabled: z.boolean(),
    provider: z.enum(ASR_PROVIDERS),
    localModel: z.enum(ASR_LOCAL_MODEL_CHOICES),
    localLanguage: z.enum(ASR_LOCAL_LANGUAGES),
    localThreads: z.number().int().min(1).max(8),
    localIdleMinutes: z.number().int().min(0).max(1440),
    modelsDir: z.string(),
    streaming: z.boolean(),
    remoteProvider: z.enum(ASR_REMOTE_PROVIDERS),
    endpoint: z.string(),
    model: z.string(),
    apiKey: z.string(),
    language: z.string(),
    wsUrl: z.string(),
    workspaceId: z.string(),
    region: z.string(),
    remoteFallbackLocal: z.boolean(),
    hotwordCorrections: z.array(hotwordCorrectionSchema).max(HOTWORD_MAX_ENTRIES),
  }),
  defaults: {
    enabled: true,
    provider: 'local' as AsrProvider,
    localModel: 'auto' as AsrLocalModelChoice,
    localLanguage: 'zh' as AsrLocalLanguage,
    localThreads: ASR_DEFAULT_THREADS,
    localIdleMinutes: ASR_DEFAULT_IDLE_MINUTES,
    modelsDir: '',
    streaming: true,
    remoteProvider: 'openai-compatible' as AsrRemoteProvider,
    endpoint: '',
    model: DEFAULT_ASR_MODEL,
    apiKey: '',
    language: 'zh',
    wsUrl: '',
    workspaceId: '',
    region: 'cn',
    remoteFallbackLocal: true,
    hotwordCorrections: DEFAULT_HOTWORD_CORRECTIONS as HotwordCorrection[],
  },
  uiHints: {
    enabled: {
      label: '启用',
      help: '默认开启：每段话说完自动转写回填会话记录（本机方式音频不出本机）。本机方式首次使用会在后台自动下载模型（SenseVoice 约 228MB；内存 ≤8GB 的机器默认 Paraformer 约 78MB），下载完成前与转写失败时静默降级为只存音频（text_source=none）。关闭后只存音频、不转写，也不再下载模型。',
      tier: 'common',
    },
    provider: {
      label: '转写方式',
      help: 'local＝本机自启（默认）：在本机 CPU 上离线识别，音频不出本机、不需要 Key；首次使用自动下载模型，会话期间常驻内存约 840MB（Paraformer 约 360MB），空闲后自动释放。remote＝配置的外部服务：按「外部服务协议」与下面的地址转写（音频会发给该服务）。',
      tier: 'common',
    },
    localModel: {
      label: '本机模型',
      help: 'auto＝按本机内存挑选（≤8GB 用 Paraformer，其余用 SenseVoice）；sensevoice-small＝SenseVoice-Small 2024-07-17 int8（228MB，常驻约 840MB，中英日韩粤，带标点与数字规整，推荐）；paraformer-zh-small＝Paraformer 中文 small 2024-03-09 int8（78MB，常驻约 360MB，中英，无标点）。模型在本页下方下载 / 删除。',
      tier: 'common',
      visibleWhen: LOCAL,
    },
    localLanguage: {
      label: '识别语种',
      help: '本机 SenseVoice 按什么语种识别（Paraformer 只认中英，不受影响）：zh＝中文（默认，中英混说照常，英文单词照样出英文）；auto＝让模型自己判语种（2026-10-04 真人样本里短句被误判成日语，「你好你好」出成「你好で」，还会漏字）；en / yue / ja / ko＝英文 / 粤语 / 日语 / 韩语。改了重新加载模型（约 0.7 秒，后台线程）。本机模型只有这几种语种：葡萄牙语 / 法语 / 俄语等语言会被硬按中文解出汉字，要转写这些语言请改用外部服务（provider=remote，openai-compatible / custom-http）并把 language 填成对应语言码（注意「外部失败时改用本机」默认开，失败段会回退本机模型）。',
      tier: 'advanced',
      visibleWhen: LOCAL,
    },
    localThreads: {
      label: '解码线程数',
      help: '每段话解码用的 CPU 线程（1–8，默认 2）：越大出字越快、越吃电，总 CPU 基本不变；超出本机核数时按核数算。',
      tier: 'advanced',
      visibleWhen: LOCAL,
    },
    localIdleMinutes: {
      label: '空闲释放（分钟）',
      help: '没有进行中的会话且空闲这么久后释放本机模型、归还内存（默认 5）；0＝不自动释放。下次说话时自动重新加载（约 0.4 秒，在后台线程里，不阻塞对话）。',
      tier: 'advanced',
      visibleWhen: LOCAL,
    },
    modelsDir: {
      label: '模型目录（留空＝自动）',
      help:
        '留空时使用 <数据根>/models/asr（模型缺失时后台自动下载）；填了就用这个目录下的 <上游模型名>/ 子目录（sensevoice-small 目录 sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17，' +
        'paraformer 目录 sherpa-onnx-paraformer-zh-small-2024-03-09，流式目录 sherpa-onnx-streaming-zipformer-small-ctc-zh-int8-2025-04-01），不自动下载；' +
        '判定「已下载」只看文件大小，加载前和点模型行「校验」时按 SHA256 核对——自己放的模型校验不过会如实说明哪个文件不对。环境变量 CPM_ASR_MODELS_DIR 在留空时仍可覆盖默认目录。',
      tier: 'advanced',
      visibleWhen: LOCAL,
    },
    streaming: {
      label: '边说边出字',
      help: '默认开：说话期间用流式小模型（Zipformer 流式 CTC 中文，约 25MB，随本机转写自动下载）实时出临时字，对话页弱化显示；这一段说完后照旧用上面的本机模型定稿，原位替换。两个模型都下好后才生效；会话期间多常驻约 130MB 内存、约单核 3% CPU，识别在后台线程里，不影响对话。外部服务方式不做边说边出字。',
      tier: 'common',
      visibleWhen: LOCAL,
    },
    remoteProvider: {
      label: '外部服务协议',
      help: 'openai-compatible：POST {endpoint}/audio/transcriptions；dashscope：阿里云百炼 REST（qwen-audio-asr 等）；dashscope-ws：Fun-ASR 实时 WS（fun-asr-realtime 等，与 Go 版 Agent 服务端的 ASR 同路）；custom-http：自定义 HTTP 转写（POST {endpoint}/api/v1/asr/transcriptions，multipart 字段 audio，Bearer Key）。',
      tier: 'common',
      visibleWhen: REMOTE,
    },
    endpoint: {
      label: '转写端点',
      help: 'openai-compatible：基地址（不含 /audio/transcriptions）；dashscope：https://dashscope.aliyuncs.com/api/v1 或百炼 compatible-mode 地址（自动补 generation 路径）；dashscope-ws：可留空（按 workspace/region 推导），或粘贴 HTTP/WS 地址自动改写；custom-http：用户自填基地址（不含 /api/v1/asr/transcriptions）。',
      tier: 'common',
      visibleWhen: REMOTE,
    },
    model: {
      label: '模型名',
      help: 'openai-compatible 如 whisper-1；dashscope 如 qwen-audio-asr；dashscope-ws 如 fun-asr-realtime；custom-http 不发送模型名。',
      tier: 'common',
      visibleWhen: REMOTE,
    },
    apiKey: {
      label: 'API Key',
      help: '明文存本地 SQLite（单机库）；留空回退环境变量 ASR_API_KEY。',
      tier: 'common',
      secret: true,
      visibleWhen: REMOTE,
    },
    language: {
      label: '语言',
      help: 'ISO 语言码（如 zh）；留空由服务端自检（仅外部服务 openai-compatible 生效；本机模型自动识别语种）。',
      tier: 'advanced',
      visibleWhen: REMOTE,
    },
    wsUrl: {
      label: 'Fun-ASR WS 地址',
      help: 'dashscope-ws 显式 WS 地址（优先级最高）；留空按转写端点 / workspace / 区域推导。',
      tier: 'advanced',
      visibleWhen: REMOTE,
    },
    workspaceId: {
      label: 'DashScope WorkSpace',
      help: '百炼 MaaS 工作空间 ID（X-DashScope-WorkSpace 头；wss://<ws>.cn-beijing.maas.aliyuncs.com）。端点是 *.maas.aliyuncs.com 时自动推导。',
      tier: 'advanced',
      visibleWhen: REMOTE,
    },
    region: { label: '区域', help: 'cn（默认）/ intl（新加坡：dashscope-intl / ap-southeast-1）。', tier: 'advanced', visibleWhen: REMOTE },
    remoteFallbackLocal: {
      label: '外部失败时改用本机',
      help: '默认开：外部服务连不上 / 鉴权失败 / 超时 / 协议出错时，这一段改用本机模型转写（只在本机模型已下载时回退，绝不为回退去下载模型；音频不出本机）。连续失败 3 次后 60 秒内直接走本机，之后再试外部服务。关掉＝外部失败就只存音频。',
      tier: 'common',
      visibleWhen: REMOTE,
    },
    hotwordCorrections: {
      label: '专有名词纠错',
      help:
        '按这张表把明确的误听改成正确写法：语音转写的定稿和边说边出的临时字（本机和外部服务都算），以及前台交给后台的原话' +
        '（改前的原话留在后台任务的上下文里，前台工具调用台账照存原文）；每次替换记一条流水账（「开发者 › 流水账」开着时）。' +
        '每项 {"from":"cloud code","to":"Claude Code"}：from 不区分大小写、空白可有可无（「cloud code」也认「CloudCode」「Cloud  Code」），' +
        '英文前后不能紧挨字母数字（不误伤 cloud codes）；要正则另加 "regex": true（to 里可用 $1）。' +
        '默认收录子智能体的专有误听（cloud code / CloudX / code X / 扣得克斯 / 寇德克斯 / open code / open hands / 格罗克 等），不收单独的 cloud / code；清空＝不纠错。',
      tier: 'advanced',
    },
  },
});

function isLegacyRemoteProvider(value: unknown): value is AsrRemoteProvider {
  return typeof value === 'string' && (ASR_REMOTE_PROVIDERS as readonly string[]).includes(value);
}

function nonEmpty(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== '';
}

type Warn = (message: string) => void;

/** 用户自己打开过转写：配置文件写了 true，或设置页 / API 写过（version>1）且当前为 true。种子值（含新默认 true）不算。 */
function enabledByUser(service: ConfigService): boolean {
  if (service.hasFile(ASR_NAMESPACE, 'enabled')) return service.getFile(ASR_NAMESPACE, 'enabled') === true;
  return service.dbVersion(ASR_NAMESPACE, 'enabled') > CONFIG_INITIAL_VERSION && service.getDb(ASR_NAMESPACE, 'enabled') === true;
}

/**
 * 旧配置兼容（AsrCenter 构造时、读配置之前调用；幂等，异常吞掉不拦启动）：旧版 asr.provider 存的是外部协议三档。
 * - 配置文件写了旧值：注册期校验已按新枚举把它剔掉（并记进「被忽略的键」）；这里按原意折算进配置中心——
 *   provider=remote + remoteProvider=原值（文件自己写了 remoteProvider 的不动），并打一行日志指路改文件；
 * - 配置中心（DB）存着旧值：设置页 / API 改过（version>1）或外部服务已配过（开着 / 端点 / Key / WS / workspace 任一非空）
 *   → provider=remote + remoteProvider=原值，原来能用的外部转写原样继续；从没碰过的种子行 → 删掉补种新默认值 local。
 *   「开着」只认用户自己打开的（配置文件写了 true，或设置页写过且为 true）：enabled 新默认是 true，刚补的种子不算「配过」。
 * fileProvider 是注册之前（校验剔除之前）从文件层读到的 asr.provider 原值。
 */
export function migrateLegacyAsrConfig(service: ConfigService, fileProvider: unknown, warn: Warn): void {
  try {
    const patch: Record<string, unknown> = {};
    const remoteWritable = (): boolean => !service.hasFile(ASR_NAMESPACE, 'remoteProvider') && service.dbVersion(ASR_NAMESPACE, 'remoteProvider') <= CONFIG_INITIAL_VERSION;
    if (isLegacyRemoteProvider(fileProvider) && !service.hasFile(ASR_NAMESPACE, 'provider')) {
      if (service.getDb(ASR_NAMESPACE, 'provider') !== 'remote') patch.provider = 'remote';
      if (remoteWritable() && service.getDb(ASR_NAMESPACE, 'remoteProvider') !== fileProvider) patch.remoteProvider = fileProvider;
      warn(
        `[config-file] asr.provider="${fileProvider}" 是旧写法（转写方式已拆成 provider=local|remote 与 remoteProvider）：本次按 provider="remote"、remoteProvider="${fileProvider}" 生效，请把配置文件改成新写法`,
      );
    }
    const dbProvider = service.getDb(ASR_NAMESPACE, 'provider');
    if (isLegacyRemoteProvider(dbProvider) && patch.provider === undefined) {
      const touched = service.dbVersion(ASR_NAMESPACE, 'provider') > CONFIG_INITIAL_VERSION;
      const configured =
        enabledByUser(service) || ['endpoint', 'apiKey', 'wsUrl', 'workspaceId'].some((key) => nonEmpty(service.get<unknown>(ASR_NAMESPACE, key, '')));
      if (touched || configured) {
        patch.provider = 'remote';
        if (remoteWritable()) patch.remoteProvider = dbProvider;
        warn(`[config] asr.provider="${dbProvider}" 已迁移为 provider="remote" + remoteProvider="${dbProvider}"（转写方式开关拆分，原外部服务配置照常生效）`);
      } else {
        service.deleteDbKey(ASR_NAMESPACE, 'provider');
        service.seedDefaults(ASR_NAMESPACE, { provider: asrConfigSpec.defaults.provider });
      }
    }
    if (Object.keys(patch).length > 0) service.setMany(ASR_NAMESPACE, patch);
  } catch (error) {
    warn(`[config] asr 旧配置迁移失败（已跳过，不影响启动）：${String(error instanceof Error ? error.message : error)}`);
  }
}

/**
 * enabled 默认值 false → true 的老库迁移（AsrCenter 构造时、migrateLegacyAsrConfig 之后调用；每次启动都跑，按条件幂等；异常吞掉不拦启动）。
 * 只换「从没改过的种子行」：DB 里 enabled 是 version=1 的 false（seedDefaults 落的旧默认），且——
 * - 配置文件没写 enabled（文件写了的以文件为准，库里那行被遮住，不去动它）；
 * - 生效的转写方式是本机（provider=local）：外部服务是用户自己配的，替他打开等于开始把音频发给外部服务，不做。
 * 换法：旧值 false（v1）补记进配置历史，写 true（v2，记历史、广播）——设置页「历史」可查，想关在设置页关掉即可；
 * 之后用户关掉（v3 false）、或新库按新默认种下的 true（v1），都不再满足条件，迁移不会重复动它。
 */
export function migrateAsrDefaultOn(service: ConfigService, log: Warn): boolean {
  try {
    if (service.hasFile(ASR_NAMESPACE, 'enabled')) return false;
    if (service.dbVersion(ASR_NAMESPACE, 'enabled') !== CONFIG_INITIAL_VERSION) return false;
    if (service.getDb(ASR_NAMESPACE, 'enabled') !== false) return false;
    if (service.get<unknown>(ASR_NAMESPACE, 'provider', asrConfigSpec.defaults.provider) !== 'local') return false;
    const version = service.migrateValue(ASR_NAMESPACE, 'enabled', true);
    log(`[config] asr.enabled：从没改过的旧默认 false 按新默认改为 true（本机语音转写默认开启，版本 1 → ${version}；旧值留在配置历史，设置页可关）`);
    return true;
  } catch (error) {
    log(`[config] asr 默认开启迁移失败（已跳过，不影响启动）：${String(error instanceof Error ? error.message : error)}`);
    return false;
  }
}
