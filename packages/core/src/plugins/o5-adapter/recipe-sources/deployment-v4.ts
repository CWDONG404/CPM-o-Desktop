/**
 * Realtime API v4 部署（semantic-v4 方言，2026-10-13 接入）的自报面：GET <端点>/v1/info（配了 Token 就带
 * `Authorization: Bearer`——MiniCPM-o 5.5 网关的渠道池按渠道回答 /v1/info，判据与建连一致：不带 Key = 通用渠道，
 * 带渠道 Key 只探得到该渠道的池，看不到的一律 404）。
 *
 * v4 部署没有 agent_tools_v2 / fc_board defaults 面（实测全 404），/v1/info 报 checkpoint profile / SDK /
 * checkpoint 文件 / 会话默认值（unit_policy、non_spoken_scheduling、tts_pad_protocol）/ worker 空闲数，
 * 但不报壳文本与参考音频——这两样得从配方来源列表里的其它来源或 Demo 预设拿。可写回的只有三项：
 * 后端方言 semantic-v4、checkpointProfileId 留空（跟随部署，说明里附部署报的 profile 供核对）、
 * nonSpokenScheduling（取会话默认值）。
 *
 * 本文件只放纯函数（判定 v4 端点 / 解析 /v1/info / 拼说明与可写回值），不发请求、不引其他来源模块；
 * 读取在 native-recipe.ts（与 v3 defaults 面同一个 getter 接缝），失败码映射在 deployment.ts。
 */
import type { O5V4DeploymentInfo, O5V4InfoFailure } from '@cpmo/protocol';
// 纯文案（证书问题三处共用的指路），不引其他来源模块
import { certificateHint } from './failures';

/** v4 方言名（与 o5-adapter WIRE_DIALECTS 同值；不引 wire-dialect，配方来源不依赖 codec 层）。 */
export const SEMANTIC_V4_DIALECT = 'semantic-v4';
/** v4 自报面路径（拼在端点基址后：WS 地址去掉 /v1/realtime 与查询串）。 */
export const V4_INFO_PATH = '/v1/info';
/** v4 网关的多端点 WS 路径：/e/<端点名>/v1/realtime（前面允许有网关前缀）。 */
const V4_ENDPOINT_PATH = /\/e\/[^/]+\/v1\/realtime$/;
/** 说明里 unit_policy 原样 JSON 的长度上限（完整值在 raw 里）。 */
const UNIT_POLICY_PREVIEW_MAX = 300;

/** 按 v4 读取的依据：dialect=当前方言就是 semantic-v4；url=只凭地址形状（/e/<名>/v1/realtime）判断。 */
export type V4Detection = 'dialect' | 'url';

/**
 * 该端点要不要按 v4 读 /v1/info：方言是 semantic-v4，或地址形如 /e/<端点名>/v1/realtime（用户贴了 v4 地址
 * 但方言还没切——正是要靠拉配方把方言改过来的场景）。都不是回 undefined（走 v3 defaults 面，行为不变）。
 */
export function detectV4Endpoint(backendWsUrl: string, dialect?: string): V4Detection | undefined {
  if (dialect === SEMANTIC_V4_DIALECT || dialect === 'semantic-v5') return 'dialect';
  try {
    return V4_ENDPOINT_PATH.test(new URL(backendWsUrl).pathname.replace(/\/+$/, '')) ? 'url' : undefined;
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function asCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

/** 空闲 worker：顶层 available_workers → workers[] 里 idle 且不在摘流的 → 模型级 available。 */
function readWorkers(root: Record<string, unknown>, model: Record<string, unknown> | undefined): O5V4DeploymentInfo['workers'] {
  const list = Array.isArray(root.workers) ? root.workers.map(asRecord).filter((item) => item !== undefined) : [];
  const idle = list.filter((worker) => worker.status === 'idle' && worker.draining !== true).length;
  return {
    available: asCount(root.available_workers) ?? (list.length > 0 ? idle : asCount(model?.available) ?? 0),
    total: list.length > 0 ? list.length : asCount(model?.workers) ?? 0,
    queueLength: asCount(root.queue_length) ?? 0,
  };
}

/**
 * /v1/info → 预览信息。形状（2026-10-13 实测）：{endpoint, protocol_version, realtime_path, workers[],
 * available_workers, queue_length, models:[{model:{profile_id, model_family, session_defaults, deployment_mode,
 * sdk_version, pt_path, …}, workers, available}]}。同一端点挂多个模型时只按第一个解读。
 * 既没有 protocol_version 也没有任何模型 profile → 不是 v4 自报面，回 undefined。
 */
export function parseV4Info(json: unknown, infoUrl: string): O5V4DeploymentInfo | undefined {
  const root = asRecord(json);
  if (root === undefined) return undefined;
  const entry = Array.isArray(root.models) ? asRecord(root.models[0]) : undefined;
  // 模型字段嵌在 models[].model 里；平铺在 models[] 项上的写法也收
  const model = asRecord(entry?.model) ?? entry;
  // A transparent upstream pool can retain its legacy label while forwarding v5 unchanged.
  const protocolVersion = model?.init_passthrough === true && asText(model.backend_protocol_version) === '5'
    ? '5' : asText(root.protocol_version);
  const profileId = asText(model?.profile_id ?? model?.checkpoint_profile_id);
  if (protocolVersion === '' && profileId === '') return undefined;
  const defaults = asRecord(model?.session_defaults);
  const unitPolicy = asRecord(defaults?.unit_policy);
  const nonSpokenScheduling = asText(defaults?.non_spoken_scheduling);
  const ttsPadProtocol = asText(defaults?.tts_pad_protocol);
  return {
    infoUrl,
    endpoint: asText(root.endpoint),
    protocolVersion,
    realtimePath: asText(root.realtime_path),
    profileId,
    modelFamily: asText(model?.model_family),
    deploymentMode: asText(model?.deployment_mode),
    sdkVersion: asText(model?.sdk_version),
    ptPath: asText(model?.pt_path),
    sessionDefaults: {
      ...(unitPolicy !== undefined ? { unitPolicy } : {}),
      ...(nonSpokenScheduling !== '' ? { nonSpokenScheduling } : {}),
      ...(ttsPadProtocol !== '' ? { ttsPadProtocol } : {}),
    },
    workers: readWorkers(root, entry),
    raw: json,
  };
}

/** 部署报的协议版本不是 4（未报按 4 算）：不建议把方言切到 semantic-v4。 */
function declaresOtherProtocol(info: O5V4DeploymentInfo): boolean {
  return info.protocolVersion !== '' && !['4', '5'].includes(info.protocolVersion);
}

/** 可写回的配置值（只有方言 / checkpointProfileId 留空 / nonSpokenScheduling；壳与音频 /v1/info 不报，不写）。 */
export function v4RecipeValues(info: O5V4DeploymentInfo): Record<string, unknown> {
  const scheduling = info.sessionDefaults.nonSpokenScheduling;
  return {
    ...(declaresOtherProtocol(info) ? {} : { 'o5-adapter.dialect': info.protocolVersion === '5' ? 'semantic-v5' : SEMANTIC_V4_DIALECT }),
    'o5-adapter.checkpointProfileId': '',
    ...(scheduling !== undefined ? { 'o5-adapter.nonSpokenScheduling': scheduling } : {}),
  };
}

const orUnreported = (value: string): string => (value !== '' ? value : '（未报）');

function unitPolicyText(unitPolicy: Record<string, unknown> | undefined): string {
  if (unitPolicy === undefined) return '（未报）';
  const text = JSON.stringify(unitPolicy);
  return text.length > UNIT_POLICY_PREVIEW_MAX ? `${text.slice(0, UNIT_POLICY_PREVIEW_MAX)}…` : text;
}

/** 预览说明：部署报了什么 + 本配方写什么（profile 附上供核对）。 */
export function describeV4Info(info: O5V4DeploymentInfo): string {
  const defaults = info.sessionDefaults;
  const reported =
    `v4 部署自报（GET ${info.infoUrl}）：端点 ${orUnreported(info.endpoint)}、protocol_version=${orUnreported(info.protocolVersion)}、` +
    `checkpoint profile ${orUnreported(info.profileId)}、SDK ${orUnreported(info.sdkVersion)}、` +
    `空闲 worker ${info.workers.available}/${info.workers.total}（排队 ${info.workers.queueLength}）；` +
    `会话默认 non_spoken_scheduling=${orUnreported(defaults.nonSpokenScheduling ?? '')}、tts_pad_protocol=${orUnreported(defaults.ttsPadProtocol ?? '')}、` +
    `unit_policy=${unitPolicyText(defaults.unitPolicy)}；checkpoint 文件 ${orUnreported(info.ptPath)}。`;
  const writes = [
    ...(declaresOtherProtocol(info) ? [] : [`后端协议 ${info.protocolVersion === '5' ? 'semantic-v5' : SEMANTIC_V4_DIALECT}`]),
    `Checkpoint Profile ID 留空（跟随部署；部署报 ${orUnreported(info.profileId)}，供核对）`,
    ...(defaults.nonSpokenScheduling !== undefined ? [`Non-spoken 调度 ${defaults.nonSpokenScheduling}`] : []),
  ];
  const protocolNote = declaresOtherProtocol(info) ? `部署报的协议版本是 ${info.protocolVersion}、不是 4，后端协议不改。` : '';
  return `${reported}${protocolNote}本配方写入：${writes.join('、')}。`;
}

/** 配方备注：/v1/info 不报的项去哪拿、unit_policy 怎么跟随部署。 */
export const V4_RECIPE_NOTES =
  '壳文本（System Segments）、System 参考音频、TTS Prompt 音频：/v1/info 不提供，本配方不改它们（保持现值）。' +
  'v4 下两个音频键是本机 WAV 或随包音频（如 builtin:ref_minicpm_signature_fix.wav），整套配方请到配方来源列表里' +
  '另选一个标了 Realtime API v4 的配方，或照 Demo 预设手填。FC Unit Policy 非空时会作为会话覆盖值随 init 发送，' +
  '想完全跟随部署的 unit_policy 就把它清空为 {}。';

/** 读 /v1/info 失败 → 一句话（拉取结果 detail；部署自报来源另按 kind 给失败码）。 */
export function describeV4InfoFailure(failure: O5V4InfoFailure): string {
  switch (failure.kind) {
    case 'network':
    case 'timeout':
      return (
        `连不上该 v4 部署的自报面（GET ${failure.url}：${failure.detail}）` +
        '——先点「测试连接」确认部署在线、地址正确、网络可达（自建部署可能要连 VPN）'
      );
    case 'tls':
      return `该 v4 部署的证书校验没通过（GET ${failure.url}：${failure.detail}）——${certificateHint(failure.detail)}；改好后重新拉取`;
    case 'http':
    case 'not-json':
    case 'shape':
      return (
        `读不到 v4 部署自报面（GET ${failure.url}：${failure.detail}）——确认「模型端点」是 Realtime API v4 部署` +
        '（形如 wss://<主机>/e/<端点名>/v1/realtime），端点名拼写正确；壳 / 参考音频等配方请从配方来源列表里另选一个来源'
      );
  }
}
