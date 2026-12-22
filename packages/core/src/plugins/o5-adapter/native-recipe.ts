/**
 * 部署原生配方拉取（2026-09-02 排障定案）：MiniCPM-o-Demo 系网关部署在 HTTP 面自报正确配方
 * —— 按 backendWsUrl 推导 expose HTTP 基址，GET /api/agent_tools_v2/defaults 与
 * /api/fc_board/defaults，解析出壳文本段 / ref 音频 / TTS prompt 音频 / checkpoint_profile_id。
 * 壳/ref 音频与 checkpoint 训练线不匹配时模型全程 listen 永不开口，照抄自报配方即通。
 *
 * Realtime API v4 部署（2026-10-13，semantic-v4 方言）没有这两个面（全 404），改读 GET <端点>/v1/info：
 * 方言是 semantic-v4、或地址形如 /e/<端点名>/v1/realtime 时走 v4 分支（解析与说明见 recipe-sources/deployment-v4.ts），
 * 其余地址仍走上面的 v3 defaults 面，行为不变。
 *
 * 拉不到不抛错（ok=false + 指路 detail，同 checkConnection 纪律）；写回配置由前端确认后走
 * 现有 PUT /config/o5-adapter（版本历史可回滚），本模块只读探测。
 */
import http from 'node:http';
import https from 'node:https';
import type { O5FcBoardDefaults, O5NativeRecipe, O5NativeRecipeResult, O5V4DeploymentInfo, O5V4InfoFailure } from '@cpmo/protocol';
import { V4_INFO_PATH, describeV4Info, describeV4InfoFailure, detectV4Endpoint, parseV4Info } from './recipe-sources/deployment-v4';

/** 部署自报面路径（agent_tools_v2 = 配方三件套；fc_board = FC profile 与 unit 预算）。 */
export const AGENT_TOOLS_DEFAULTS_PATH = '/api/agent_tools_v2/defaults';
export const FC_BOARD_DEFAULTS_PATH = '/api/fc_board/defaults';

/** 单端点 GET 超时（两端点并发，整体不超过它 + 解析开销）。 */
export const DEFAULTS_FETCH_TIMEOUT_MS = 8_000;

/**
 * backendWsUrl → expose HTTP 基址：ws→http / wss→https，丢 query/hash，
 * 去掉末尾的 WS 挂载路径（/v1/realtime = examples/realtime 简单协议；/ws = 本地默认端点）。
 * 其余路径原样保留（网关 expose 前缀如 /expose/850187 属于基址）。URL 非法时抛错。
 */
export function deriveDefaultsBaseUrl(backendWsUrl: string): string {
  const url = new URL(backendWsUrl);
  const protocol = url.protocol === 'wss:' ? 'https:' : url.protocol === 'ws:' ? 'http:' : url.protocol;
  let pathname = url.pathname.replace(/\/+$/, '');
  if (pathname.endsWith('/v1/realtime')) {
    pathname = pathname.slice(0, -'/v1/realtime'.length);
  } else if (pathname.endsWith('/ws')) {
    pathname = pathname.slice(0, -'/ws'.length);
  }
  return `${protocol}//${url.host}${pathname.replace(/\/+$/, '')}`;
}

/** 部署侧 segment 形状的防御性读取（kind/type 两写法都见过；audio 路径可能嵌套或平铺）。 */
interface RawSegmentView {
  kind?: unknown;
  type?: unknown;
  text?: unknown;
  audio?: unknown;
  file_path?: unknown;
}

function segmentKind(segment: RawSegmentView): string {
  const kind = segment.kind ?? segment.type;
  return typeof kind === 'string' ? kind : '';
}

function audioFilePath(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && value !== null) {
    const shaped = value as { file_path?: unknown; path?: unknown; audio?: unknown };
    if (typeof shaped.file_path === 'string') return shaped.file_path;
    if (typeof shaped.path === 'string') return shaped.path;
    if (shaped.audio !== undefined) return audioFilePath(shaped.audio);
  }
  return '';
}

function asProfileId(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return '';
}

/**
 * agent_tools_v2/defaults → 配方三件套：壳文本段 = segments 里最后一个 text 段之前的
 * 全部 text 段（最后一个 text 段是部署默认任务提示词，CPM-o Desktop 每会话自组，仅留作预览）；
 * ref 音频 = 首个 audio 段 file_path。形状不认识（无 default_system.segments 等字段）回 undefined。
 */
export function parseAgentToolsDefaults(json: unknown): O5NativeRecipe | undefined {
  if (typeof json !== 'object' || json === null) return undefined;
  const root = json as {
    default_system?: { segments?: unknown };
    default_tts_prompt_audio?: unknown;
    checkpoint_profile_id?: unknown;
  };
  const segments = Array.isArray(root.default_system?.segments) ? (root.default_system.segments as RawSegmentView[]) : undefined;
  if (segments === undefined && root.default_tts_prompt_audio === undefined && root.checkpoint_profile_id === undefined) {
    return undefined;
  }
  const texts: string[] = [];
  let refAudioPath = '';
  for (const segment of segments ?? []) {
    if (typeof segment !== 'object' || segment === null) continue;
    const kind = segmentKind(segment);
    if (kind === 'text' && typeof segment.text === 'string') {
      texts.push(segment.text);
    } else if (kind === 'audio' && refAudioPath === '') {
      refAudioPath = audioFilePath(segment.audio ?? segment.file_path);
    }
  }
  const toolNames = readToolNames((root.default_system as { tools?: unknown } | undefined)?.tools);
  const { distribution, hint } = inferDelegationDistribution(toolNames);
  return {
    shellSegments: texts.slice(0, -1),
    systemRefAudioPath: refAudioPath,
    ttsPromptAudioPath: audioFilePath(root.default_tts_prompt_audio),
    checkpointProfileId: asProfileId(root.checkpoint_profile_id),
    taskPrompt: texts.at(-1) ?? '',
    toolNames,
    delegationDistribution: distribution,
    delegationHint: hint,
  };
}

/** default_system.tools[] → 函数名（OpenAI function 形状 / 平铺 name 两写法都收）。 */
function readToolNames(tools: unknown): string[] {
  if (!Array.isArray(tools)) return [];
  const names: string[] = [];
  for (const tool of tools) {
    if (typeof tool !== 'object' || tool === null) continue;
    const shaped = tool as { function?: { name?: unknown }; name?: unknown };
    const name = shaped.function?.name ?? shaped.name;
    if (typeof name === 'string' && name !== '') names.push(name);
  }
  return names;
}

/**
 * 工具面 → 委派训练分布推断（辅助判断，不自动写配置）。
 * 依据：训练数据的工具面与部署自报的默认工具面同源——含 delegation_control 即 control-send 分布；
 * 只有 delegate_task 时无法仅凭名称区分执行语义；CPM-o Desktop 固定使用单工具投信。
 */
export function inferDelegationDistribution(toolNames: readonly string[]): {
  distribution: O5NativeRecipe['delegationDistribution'];
  hint: string;
} {
  if (toolNames.length === 0) return { distribution: 'unknown', hint: '部署未报工具面，无法推断委派分布——向训练侧核对该 checkpoint 训的是哪版数据' };
  const hasControl = toolNames.includes('delegation_control');
  const hasDelegate = toolNames.some((name) => /^delegate(_task)?$/.test(name));
  if (hasControl) {
    return {
      distribution: 'control_send',
      hint: '部署工具面含 delegation_control，可能采用双工具训练分布，与当前 delegate_task(message) 单工具投信协议不兼容；请核对或更换 checkpoint，CPM-o Desktop 不会恢复双工具。',
    };
  }
  if (hasDelegate) {
    return {
      distribution: 'delegate_only',
      hint:
        '部署工具面只有 delegate_task，但仅凭工具名无法确定执行语义：CPM-o Desktop 固定使用 message 单工具投信，' +
        '同一会话的后续请求进入当前后台任务；请核对 checkpoint 是否支持该协议。',
    };
  }
  return { distribution: 'no_delegation', hint: '工具面无委派工具——该部署不是委派型 checkpoint，delegate_task 大概率不会被调用' };
}

/** fc_board/defaults → checkpoint_profile_id（顶层或 profile 嵌套）+ 原样 JSON 供人工判断。 */
export function parseFcBoardDefaults(json: unknown): O5FcBoardDefaults | undefined {
  if (typeof json !== 'object' || json === null) return undefined;
  const root = json as { checkpoint_profile_id?: unknown; profile?: unknown; default_profile?: unknown };
  const nested = (value: unknown): unknown =>
    typeof value === 'object' && value !== null ? (value as { checkpoint_profile_id?: unknown }).checkpoint_profile_id : undefined;
  return {
    checkpointProfileId: asProfileId(root.checkpoint_profile_id ?? nested(root.profile) ?? nested(root.default_profile)),
    raw: json,
  };
}

/** 测试接缝：HTTP GET 注入（缺省 node http/https 实现，尊重 tlsInsecureSkipVerify）。 */
export type DefaultsGetter = (url: string) => Promise<{ status: number; body: string }>;

/** 证书校验失败的错误码（自签 / 过期 / 链不全 / 域名不符；配方来源的受限 GET 同用这一份）。 */
export const TLS_ERROR_CODES: ReadonlySet<string> = new Set([
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/** 缺省 getter 的整体超时（消息文本与改造前一致：v3 拉取说明不变）。 */
class DefaultsTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`请求超时（${timeoutMs}ms）`);
    this.name = 'DefaultsTimeoutError';
  }
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' ? code : '';
}

/** 网络层错误分类（v4 /v1/info 失败要分「证书 / 超时 / 连不上」给不同的下一步）。 */
function classifyNetworkError(error: unknown): 'tls' | 'timeout' | 'network' {
  if (error instanceof AggregateError && error.errors.length > 0) {
    const kinds = new Set(error.errors.map((item) => classifyNetworkError(item)));
    return kinds.size === 1 ? [...kinds][0]! : 'network';
  }
  if (TLS_ERROR_CODES.has(errorCode(error))) return 'tls';
  if (error instanceof DefaultsTimeoutError || errorCode(error) === 'ETIMEDOUT') return 'timeout';
  return 'network';
}

function createHttpGetter(options: {
  headers: Record<string, string>;
  tlsInsecureSkipVerify: boolean;
  timeoutMs: number;
}): DefaultsGetter {
  return (target) =>
    new Promise((resolve, reject) => {
      const parsed = new URL(target);
      const lib = parsed.protocol === 'https:' ? https : http;
      const request = lib.get(
        parsed,
        {
          headers: { accept: 'application/json', ...options.headers },
          // 自签/内网 CA 的部署（同 WS 连接与连通检测；配置项 o5-adapter.tlsInsecureSkipVerify）
          ...(parsed.protocol === 'https:' && options.tlsInsecureSkipVerify ? { rejectUnauthorized: false } : {}),
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('end', () =>
            resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
          );
          response.on('error', reject);
        },
      );
      request.on('error', reject);
      request.setTimeout(options.timeoutMs, () => request.destroy(new DefaultsTimeoutError(options.timeoutMs)));
    });
}

export interface FetchNativeRecipeOptions {
  backendWsUrl: string;
  /** 当前后端方言（o5-adapter.dialect）：semantic-v4 → 读 v4 /v1/info；缺省只凭地址形状判断。 */
  dialect?: string;
  tlsInsecureSkipVerify?: boolean;
  /** 鉴权头（buildAuthHeaders 产物；网关部署与 WS 面同一套 Bearer）。 */
  headers?: Record<string, string>;
  /** 测试接缝：注入后跳过真实网络。 */
  getter?: DefaultsGetter;
  timeoutMs?: number;
}

/**
 * 把网络层错误说成一句人话。Node 连多地址（IPv4/IPv6 happy-eyeballs）全部失败时抛 AggregateError，
 * 它的 message 是空串、真正原因在 errors[].code（ECONNREFUSED / ETIMEDOUT…）——直接取 message 会拼出「agent_tools_v2：；」。
 */
export function describeFetchError(error: unknown): string {
  if (error instanceof AggregateError) {
    const inner = [...new Set(error.errors.map((item) => describeFetchError(item)).filter((text) => text !== ''))];
    if (inner.length > 0) return inner.join('；');
  }
  if (error instanceof Error) {
    const detail = error as NodeJS.ErrnoException & { address?: string; port?: number };
    const message = detail.message.trim();
    const code = typeof detail.code === 'string' ? detail.code : '';
    const where = typeof detail.address === 'string' ? `${detail.address}${typeof detail.port === 'number' ? `:${detail.port}` : ''}` : '';
    const parts = [
      message !== '' ? message : code,
      message !== '' && code !== '' && !message.includes(code) ? code : '',
      where !== '' && !message.includes(where) ? where : '',
    ].filter((text) => text !== '');
    if (parts.length > 0) return parts.join(' ');
    return error.name !== '' ? error.name : '网络错误';
  }
  const text = String(error).trim();
  return text !== '' ? text : '网络错误';
}

/** 单端点探测：拿到 JSON 或一句失败原因（HTTP 状态 / 网络错误 / 非 JSON）；network=true 表示连接层就失败了。 */
async function probeDefaults(
  getter: DefaultsGetter,
  url: string,
): Promise<{ json?: unknown; failure?: string; network?: boolean; status?: number }> {
  try {
    const { status, body } = await getter(url);
    if (status !== 200) return { failure: `HTTP ${status}`, status };
    try {
      return { json: JSON.parse(body) as unknown };
    } catch {
      return { failure: '响应不是 JSON' };
    }
  } catch (error) {
    return { failure: `连接失败：${describeFetchError(error)}`, network: true };
  }
}

/** v4 自报面探测：拿到 /v1/info 解析结果，或一条分好类的失败（证书 / 超时 / 连不上 / 状态码 / 非 JSON / 形状）。 */
async function probeV4Info(getter: DefaultsGetter, url: string): Promise<{ info: O5V4DeploymentInfo } | { failure: O5V4InfoFailure }> {
  let response: { status: number; body: string };
  try {
    response = await getter(url);
  } catch (error) {
    return { failure: { kind: classifyNetworkError(error), url, detail: `连接失败：${describeFetchError(error)}` } };
  }
  if (response.status !== 200) return { failure: { kind: 'http', url, status: response.status, detail: `HTTP ${response.status}` } };
  let json: unknown;
  try {
    json = JSON.parse(response.body) as unknown;
  } catch {
    return { failure: { kind: 'not-json', url, detail: '响应不是 JSON' } };
  }
  const info = parseV4Info(json, url);
  if (info !== undefined) return { info };
  return { failure: { kind: 'shape', url, detail: '响应形状不认识（没有 protocol_version，也没有 models[].model.profile_id）' } };
}

export async function fetchNativeRecipe(options: FetchNativeRecipeOptions): Promise<O5NativeRecipeResult> {
  const fetchedAt = Date.now();
  if (options.backendWsUrl.trim() === '') {
    return { ok: false, baseUrl: '', detail: '未配置模型端点：先在本页填好「模型端点」再拉取', fetchedAt };
  }
  let baseUrl: string;
  try {
    baseUrl = deriveDefaultsBaseUrl(options.backendWsUrl);
  } catch {
    return {
      ok: false,
      baseUrl: '',
      detail: `模型端点不是合法 URL：${options.backendWsUrl}（先在本页配好「模型端点」再拉取）`,
      fetchedAt,
    };
  }
  const getter =
    options.getter ??
    createHttpGetter({
      headers: options.headers ?? {},
      tlsInsecureSkipVerify: options.tlsInsecureSkipVerify === true,
      timeoutMs: options.timeoutMs ?? DEFAULTS_FETCH_TIMEOUT_MS,
    });
  // v4 部署：读 <端点>/v1/info（配了 Token 就带 Bearer——MiniCPM-o 5.5 网关的渠道池按渠道回答 /v1/info，不带 Key = 通用渠道、
  // 探渠道池一律 404；自签证书同样尊重 tlsInsecureSkipVerify）
  const v4 = detectV4Endpoint(options.backendWsUrl, options.dialect);
  let v4Note = '';
  if (v4 !== undefined) {
    const probed = await probeV4Info(getter, `${baseUrl}${V4_INFO_PATH}`);
    if ('info' in probed) return { ok: true, baseUrl, detail: describeV4Info(probed.info), fetchedAt, v4Info: probed.info };
    const failure = probed.failure;
    const connection = failure.kind === 'network' || failure.kind === 'timeout' || failure.kind === 'tls';
    if (v4 === 'dialect' || connection) {
      return {
        ok: false,
        baseUrl,
        detail: describeV4InfoFailure(failure),
        fetchedAt,
        v4InfoFailure: failure,
        ...(connection ? { unreachable: true } : {}),
      };
    }
    // 只凭地址形状判成 v4、部署在线却没有 /v1/info：可能是挂在同形路径上的 v3 部署，退回 v3 defaults 面再读
    v4Note = `（先按 v4 读 ${failure.url}：${failure.detail}，已改按 v3 defaults 面读取）`;
  }
  const [agentTools, fcBoardProbe] = await Promise.all([
    probeDefaults(getter, `${baseUrl}${AGENT_TOOLS_DEFAULTS_PATH}`),
    probeDefaults(getter, `${baseUrl}${FC_BOARD_DEFAULTS_PATH}`),
  ]);
  const recipe = agentTools.json !== undefined ? parseAgentToolsDefaults(agentTools.json) : undefined;
  const fcBoard = fcBoardProbe.json !== undefined ? parseFcBoardDefaults(fcBoardProbe.json) : undefined;
  const agentToolsFailure = agentTools.failure ?? (agentTools.json !== undefined && recipe === undefined ? '响应形状不认识（无 default_system.segments）' : undefined);
  const fcBoardFailure = fcBoardProbe.failure ?? (fcBoardProbe.json !== undefined && fcBoard === undefined ? '响应形状不认识' : undefined);

  let detail: string;
  if (recipe !== undefined) {
    const profileId = recipe.checkpointProfileId !== '' ? recipe.checkpointProfileId : fcBoard?.checkpointProfileId ?? '';
    detail =
      `已拉取部署自报配方：壳文本 ${recipe.shellSegments.length} 段、ref 音频 ${recipe.systemRefAudioPath || '（无）'}、` +
      `checkpoint_profile_id=${profileId || '（未报）'}；工具面 [${recipe.toolNames.join(', ') || '未报'}] → ${recipe.delegationHint}` +
      (fcBoardFailure !== undefined ? `（fc_board 面：${fcBoardFailure}）` : '');
  } else if (fcBoard !== undefined) {
    detail =
      `该部署拉不到 agent_tools_v2 defaults 面（${agentToolsFailure ?? '未知原因'}），无法自动写入配方；` +
      `fc_board 报 checkpoint_profile_id=${fcBoard.checkpointProfileId || '（未报）'}，仅供人工核对训练线`;
  } else if (agentTools.network === true || fcBoardProbe.network === true) {
    // 连接层就失败了：先别下「没有自报面」的结论，部署可能根本没在线 / 地址不对 / 网络不通
    detail =
      `连不上该部署的 HTTP 面（agent_tools_v2：${agentToolsFailure ?? '未知原因'}；fc_board：${fcBoardFailure ?? '未知原因'}）` +
      '——先点「测试连接」确认部署在线、地址正确、网络可达（自建部署可能要连 VPN）；连得上仍拉不到时，配方需手填';
  } else {
    detail =
      `该部署无 defaults 自报面（agent_tools_v2：${agentToolsFailure ?? '未知原因'}；fc_board：${fcBoardFailure ?? '未知原因'}）` +
      '——常见于 MiniCPM-o5-runtime 直起的网关或旧版部署；配方（壳文本 / ref 与 TTS 音频路径 / checkpointProfileId / unitPolicy）需手填：' +
      '与完整配置模板同一 checkpoint 时直接沿用模板里的 MiniCPM-o 5.5 配方，否则向模型侧索要';
  }
  const unreachable = recipe === undefined && fcBoard === undefined && (agentTools.network === true || fcBoardProbe.network === true);
  return {
    ok: recipe !== undefined || fcBoard !== undefined,
    baseUrl,
    detail: `${detail}${v4Note}`,
    fetchedAt,
    ...(recipe !== undefined ? { recipe } : {}),
    ...(fcBoard !== undefined ? { fcBoard } : {}),
    ...(unreachable ? { unreachable: true } : {}),
    ...(agentTools.status !== undefined ? { agentToolsStatus: agentTools.status } : {}),
  };
}
