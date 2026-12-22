/**
 * 部署自报来源：沿用 native-recipe.ts（{expose}/api/agent_tools_v2/defaults + /api/fc_board/defaults），
 * 把自报的壳文本 / 参考音频 / TTS 音频 / checkpoint profile 转成一份配方，与其他来源走同一套预览与写入。
 * 很多部署（MiniCPM-o5-runtime 直起的网关、旧版部署）没有这个自报面——失败文案让用户从来源列表里另选一个来源。
 *
 * Realtime API v4 部署（方言 semantic-v4，或地址形如 /e/<端点名>/v1/realtime）改读 <端点>/v1/info：
 * 它只报 profile / 会话默认值 / worker，不报壳与参考音频，所以配方只写方言、checkpointProfileId 留空（跟随部署）
 * 与 nonSpokenScheduling 三项（见 deployment-v4.ts），壳与音频保持现值、备注指向配方来源列表。
 */
import type { O5RecipeDeploymentInfo, O5RecipeEntry, O5RecipeFailure, O5RecipeSourceConfig, O5V4DeploymentInfo, O5V4InfoFailure } from '@cpmo/protocol';
import { DEFAULTS_FETCH_TIMEOUT_MS, fetchNativeRecipe } from '../native-recipe';
import { hostOfUrl } from './common';
import { V4_RECIPE_NOTES, v4RecipeValues } from './deployment-v4';
import { recipeFailure } from './failures';
import type { RecipeSourceAdapter, RecipeSourceFetchOutcome } from './types';

/** 部署自报转成的那一份配方的编号。 */
export const DEPLOYMENT_RECIPE_ID = 'deployment-self-report';

/** v4 /v1/info 读取失败 → 失败码（复用既有码，界面六语文案照常；技术细节附 /v1/info 地址与原因）。 */
function failureFromV4Info(source: O5RecipeSourceConfig, failure: O5V4InfoFailure): O5RecipeFailure {
  const base = { sourceLabel: source.label, sourceType: source.type };
  const host = hostOfUrl(failure.url);
  const params = { host, url: failure.url, detail: `GET ${failure.url}：${failure.detail}` };
  switch (failure.kind) {
    case 'tls':
      return recipeFailure({ ...base, code: 'tls', step: 'connect', params });
    case 'timeout':
      return recipeFailure({ ...base, code: 'timeout', step: 'connect', params: { ...params, timeoutMs: DEFAULTS_FETCH_TIMEOUT_MS } });
    case 'network':
      return recipeFailure({ ...base, code: 'unreachable', step: 'connect', params });
    case 'http':
      return recipeFailure({
        ...base,
        code: 'http-status',
        step: 'read',
        params: {
          ...params,
          ...(failure.status !== undefined ? { status: failure.status } : {}),
          detail: `${params.detail}（v4 部署在 <端点>/v1/info 自报；确认端点名拼写，或该部署不是 Realtime API v4）`,
        },
      });
    case 'not-json':
      return recipeFailure({ ...base, code: 'not-json', step: 'read', params });
    case 'shape':
      return recipeFailure({ ...base, code: 'bad-response', step: 'validate', params });
  }
}

/** v4 自报 → 一份默认配方（三项可写回值 + 说明；壳与音频不写）。 */
function v4Outcome(location: string, info: O5V4DeploymentInfo, detail: string, deployment: O5RecipeDeploymentInfo): RecipeSourceFetchOutcome {
  const entry: O5RecipeEntry = {
    id: DEPLOYMENT_RECIPE_ID,
    label: '部署自报配方（v4 /v1/info）',
    description: detail,
    default: true,
    values: v4RecipeValues(info),
    notes: V4_RECIPE_NOTES,
  };
  return { ok: true, location, catalog: { version: 1, recipes: [entry] }, warnings: [], deployment };
}

export const deploymentRecipeSource: RecipeSourceAdapter = {
  type: 'deployment',
  readiness(_source, context) {
    const endpoint = context.o5.backendWsUrl.trim();
    if (endpoint === '') return 'missing-endpoint';
    try {
      new URL(endpoint);
      return undefined;
    } catch {
      return 'invalid-config';
    }
  },
  async fetch(source, context): Promise<RecipeSourceFetchOutcome> {
    const base = { sourceLabel: source.label, sourceType: source.type };
    const endpoint = context.o5.backendWsUrl.trim();
    if (endpoint === '') return { ok: false, location: '', failure: recipeFailure({ ...base, code: 'missing-endpoint', step: 'prepare' }) };
    const headers: Record<string, string> = context.o5.backendToken.trim() !== '' ? { Authorization: `Bearer ${context.o5.backendToken.trim()}` } : {};
    const result = await fetchNativeRecipe({
      backendWsUrl: endpoint,
      ...(context.o5.dialect !== undefined ? { dialect: context.o5.dialect } : {}),
      tlsInsecureSkipVerify: context.o5.tlsInsecureSkipVerify,
      headers,
      ...(context.deploymentGetter !== undefined ? { getter: context.deploymentGetter } : {}),
    });
    const deployment: O5RecipeDeploymentInfo = {
      baseUrl: result.baseUrl,
      detail: result.detail,
      ...(result.recipe !== undefined ? { recipe: result.recipe } : {}),
      ...(result.fcBoard !== undefined ? { fcBoard: result.fcBoard } : {}),
      ...(result.v4Info !== undefined ? { v4Info: result.v4Info } : {}),
    };
    if (result.baseUrl === '') {
      return { ok: false, location: endpoint, deployment, failure: recipeFailure({ ...base, code: 'invalid-config', step: 'prepare', params: { endpoint } }) };
    }
    if (result.v4Info !== undefined) return v4Outcome(result.baseUrl, result.v4Info, result.detail, deployment);
    if (result.v4InfoFailure !== undefined) {
      return { ok: false, location: result.baseUrl, deployment, failure: failureFromV4Info(source, result.v4InfoFailure) };
    }
    const recipe = result.recipe;
    if (recipe === undefined) {
      const host = hostOfUrl(result.baseUrl);
      // 连接层就失败（部署不在线 / 地址不对 / 网络不通）与「部署在线但没有自报面」分开说
      const status = result.agentToolsStatus;
      const failure = result.unreachable === true
        ? recipeFailure({ ...base, code: 'unreachable', step: 'connect', params: { host, url: result.baseUrl } })
        : recipeFailure({
            ...base,
            code: 'no-native-recipe',
            step: 'read',
            params: {
              host,
              url: result.baseUrl,
              ...(status !== undefined ? { status } : {}),
              ...(result.fcBoard?.checkpointProfileId ? { detail: `fc_board 报 checkpoint_profile_id=${result.fcBoard.checkpointProfileId}，仅供核对` } : {}),
            },
          });
      return { ok: false, location: result.baseUrl, deployment, failure };
    }
    const profileId = recipe.checkpointProfileId !== '' ? recipe.checkpointProfileId : result.fcBoard?.checkpointProfileId ?? '';
    const values: Record<string, unknown> = {
      'o5-adapter.systemSegments': recipe.shellSegments,
      'o5-adapter.systemRefAudioPath': recipe.systemRefAudioPath,
      'o5-adapter.ttsPromptAudioPath': recipe.ttsPromptAudioPath,
      ...(profileId !== '' ? { 'o5-adapter.checkpointProfileId': profileId } : {}),
    };
    const entry: O5RecipeEntry = {
      id: DEPLOYMENT_RECIPE_ID,
      label: '部署自报配方',
      description: result.detail,
      default: true,
      values,
    };
    return { ok: true, location: result.baseUrl, catalog: { version: 1, recipes: [entry] }, warnings: [], deployment };
  },
};
