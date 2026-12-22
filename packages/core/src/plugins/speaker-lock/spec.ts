/**
 * speakerLock 配置面（namespace 'speakerLock'）。
 *
 * mode:
 *   off     = 完全关闭，不提取声纹（默认——模型未下载时不该偷偷工作）
 *   observe = 提取打分、打 trace 日志，不拦截（建议先用它看几句的分数）
 *   enforce = 真拦截：VAD 收段时发现非主人，整段丢弃（不落库、不转写、不进模型）
 *
 * 模型：3D-Speaker CAM++（sherpa-onnx 导出，192 维，约 27MB）
 * 落点：<数据根>/models/speaker/3dspeaker_speech_campplus_sv_zh-cn_16k-common/model.onnx（modelsDir 留空 = 自动目录）
 * 安装包不带模型：mode 从 off 切到 observe / enforce 时（或启动时已开着）自动后台下载一次，见 index.ts；默认 off 时绝不下载。
 */
import { z } from 'zod';
import { defineConfigSpec } from '../../services/configurable';

export const SPEAKER_LOCK_NAMESPACE = 'speakerLock';
/** <数据根>/models/speaker/ 下的模型目录名（= 上游模型名）。 */
export const SPEAKER_LOCK_MODEL_DIR = '3dspeaker_speech_campplus_sv_zh-cn_16k-common';

/**
 * CAM++ 声纹模型文件：体积 / SHA256 为 **2026-12-21 重新核对**后的真实值，三方一致——
 * GitHub release 与 hf-mirror 各整文件下载一次本机 shasum -a 256（逐字节相同），加上 hf-mirror 的 `X-Linked-ETag`
 * （= HF LFS 对象的 sha256）。核对脚本见下方 `test/model-manifest-real.test.ts`（CPM_MODEL_MANIFEST_REAL=1）。
 *
 * ⚠️ 2026-10-09 初次登记的 `size: 28_281_138` / `sha256: f682b514…` 与两个源上的文件都对不上（体积差 1 字节、
 * 哈希完全不同），于是下载器在比体积那一步就判「上游文件体积与清单不符」并换源，换完两个源都一样——
 * 声纹模型因此**从来没有人下载成功过**，且报错看起来像网络问题（内测反馈 2026-12-18「挂了梯子也下载不了」）。
 * 清单里的常量是硬校验的唯一事实源：改模型 / 改源时必须按上面的方式重新实测，不能照抄旧值。
 *
 * 宿主先比体积（快速拦截下载不完整），worker 加载前再验 SHA256（损坏的 .onnx 会让 ORT 直接 abort 整个进程，同 ASR）。
 * 下载源按顺序回退；GitHub tag 名里的 "recongition" 是上游原样拼写。
 */
export const SPEAKER_LOCK_MODEL = {
  /** 模型标识（= 上游模型名 / 自动目录名）。 */
  id: SPEAKER_LOCK_MODEL_DIR,
  /** 显示名（设置页模型卡）。 */
  label: '3D-Speaker CAM++',
  sampleRateHz: 16_000,
  language: 'zh-CN',
  rel: 'model.onnx',
  size: 28_281_139,
  sha256: 'e6af4d4c444f3dab01d991bb9b7d5af98eb979e329f6c8880a19d5553561ed25',
  /** 嵌入维度（sherpa 加载后报告的 dim）。 */
  dim: 192,
  sources: [
    'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx',
    'https://hf-mirror.com/csukuangfj/speaker-embedding-models/resolve/main/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx',
  ],
} as const;

const MODEL_MB = Math.round(SPEAKER_LOCK_MODEL.size / 1024 / 1024);
const MODEL_HINT = `<数据根>/models/speaker/${SPEAKER_LOCK_MODEL_DIR}/${SPEAKER_LOCK_MODEL.rel}（约 ${MODEL_MB}MB）`;

export const speakerLockConfigSpec = defineConfigSpec({
  namespace: SPEAKER_LOCK_NAMESPACE,
  label: '声纹锁（嘈杂环境过滤）',
  description: `会话声纹锁：首句话隐式注册主人声纹，后续非主人声音被过滤（不转写、不打断 AI）。依赖本机 CAM++ 声纹模型 ${MODEL_HINT}，开启后自动下载；模型未就绪时自动降级为不拦截。`,
  schema: z.object({
    mode: z.enum(['off', 'observe', 'enforce']),
    acceptThreshold: z.number().min(0).max(1),
    rejectThreshold: z.number().min(0).max(1),
    trustEnrollSec: z.number().positive(),
    earlyScoreSec: z.number().positive(),
    numThreads: z.number().int().min(1).max(4),
    modelsDir: z.string(),
  }),
  defaults: {
    mode: 'off' as const,
    acceptThreshold: 0.35,
    rejectThreshold: 0.25,
    trustEnrollSec: 6.0,
    earlyScoreSec: 2.0,
    numThreads: 1,
    modelsDir: '',
  },
  uiHints: {
    mode: {
      label: '工作模式',
      help: `off＝关闭（默认）；observe＝只打分记日志、不拦截（建议先用它看几句的分数）；enforce＝真拦截：非主人声音的语音段不落库、不转写、不进模型。开启后自动下载约 ${MODEL_MB}MB 的 CAM++ 声纹模型（下载进度与状态见上方模型卡）；模型未就绪（下载中 / 失败 / 体积不符）时自动降级为不拦截，并在 trace 里记一行。`,
      tier: 'common',
    },
    acceptThreshold: {
      label: '放行阈值',
      help: 'cosine 相似度 ≥ 此值放行（默认 0.35）。误拦截多就调低。',
      tier: 'advanced',
    },
    rejectThreshold: {
      label: '拒绝阈值',
      help: 'cosine 相似度 ≤ 此值拒绝（默认 0.25）。两值之间为不确定区，一律放行、不混入声纹。',
      tier: 'advanced',
    },
    trustEnrollSec: {
      label: '信任积累（秒）',
      help: '主人声纹积累到此时长才允许硬拒绝（默认 6 秒）。低于此只观察不拒绝——样本太少时低分反映的是样本量而不是说话人。',
      tier: 'advanced',
    },
    earlyScoreSec: {
      label: '提前打分（秒）',
      help: '说话超过此时长即可提前打分，在段结束前就能判定（默认 2 秒；预留给中途打断用）。',
      tier: 'advanced',
    },
    numThreads: {
      label: '推理线程数',
      help: 'CAM++ 推理用的 CPU 线程（1–4，默认 1；3 秒音频约 40ms 出向量，一般不用调）。',
      tier: 'advanced',
    },
    modelsDir: {
      label: '模型目录（留空＝自动）',
      help: `留空时自动使用 <数据根>/models/speaker/${SPEAKER_LOCK_MODEL_DIR}/${SPEAKER_LOCK_MODEL.rel}，开启声纹锁时自动下载到这里；当前实际路径见上方模型卡。只在调试时手动指定——自定义目录里的模型文件由你自己放，不会自动下载，也不能在界面上删除。`,
      tier: 'advanced',
    },
  },
});
