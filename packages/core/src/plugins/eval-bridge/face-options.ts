/**
 * 协议 / 档位取值（evalBridge.protocol / evalBridge.profile）：命令行 > 环境变量 > 配置文件 > 设置页 > 默认。
 * 与 config.ts 的 resolveEvalBridgeOptions 分开（后者的返回形状是既有契约，不扩字段）。
 */
import { DEFAULT_EVAL_PROFILE_NAMES, isValidEvalProfileName } from '../interaction-bridge/eval-profiles';
import { ENV_EVAL_PROFILE, ENV_EVAL_PROTOCOL, envText, type EvalBridgeConfig } from './config';
import { DEFAULT_EVAL_PROTOCOL, EVAL_PROTOCOLS, isEvalProtocol, type EvalProtocol } from './faces/types';

export interface EvalFaceOverrides {
  protocol?: string;
  profile?: string;
}

export interface EvalFaceOptions {
  protocol: EvalProtocol;
  profile: string;
}

export type EvalFaceResolution = { ok: true; options: EvalFaceOptions } | { ok: false; error: string };

/**
 * 解析协议与档位名（只做字面校验：协议必须在 EVAL_PROTOCOLS 内，档位名必须合法；档位是否存在由调用方经
 * interactionBridge.resolveProfile 判定——评测口径下未知档位必须报错，不能静默回落）。
 */
export function resolveEvalFaceOptions(
  config: Pick<EvalBridgeConfig, 'protocol' | 'profile'>,
  env: NodeJS.ProcessEnv,
  overrides: EvalFaceOverrides = {},
): EvalFaceResolution {
  const protocol = (overrides.protocol ?? envText(env, ENV_EVAL_PROTOCOL) ?? config.protocol ?? DEFAULT_EVAL_PROTOCOL).trim();
  if (!isEvalProtocol(protocol)) return { ok: false, error: `不认识的评测协议「${protocol}」（可用：${EVAL_PROTOCOLS.join(' / ')}）` };
  const rawProfile = (overrides.profile ?? envText(env, ENV_EVAL_PROFILE) ?? config.profile ?? '').trim();
  const profile = rawProfile === '' ? DEFAULT_EVAL_PROFILE_NAMES.full : rawProfile;
  if (!isValidEvalProfileName(profile)) return { ok: false, error: `档位名「${profile}」不合法（小写字母 / 数字 / . _ -，1–64 字符）` };
  return { ok: true, options: { protocol, profile } };
}
