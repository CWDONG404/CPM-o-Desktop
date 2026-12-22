/**
 * 前台直调清单（日常会话 = 档位 full 的 frontendTools）的读写纯函数：能力页 GET / PUT /api/v1/tools/foreground-direct。
 *
 * 选进清单的任务模型工具（内建 / MCP / 热注册）会出现在新会话的前台工具面，由语音模型直接调用——
 * 不经后台 LLM、**也不经授权卡**（brain.executeTool(surface=frontend)），所以写入前逐个校验：
 * - 当前权限档位下需要授权的一律拒收（清单里原有的也算：PUT 是整体确认，不替绕开授权卡的工具续期）；
 * - 新加的名字必须在任务模型工具面里，且不能与前台内建 / 已投影到前台的工具同名（那些走各自分支，直调不会生效）；
 *   清单里原有、此刻暂时不在工具面的（所属 MCP 服务停用、热注册工具下线）照留——重新上线即恢复直调，
 *   否则只要一个 server 停着，清单里别的工具就都删不掉；
 * - 去空白、去重保序，最多 FOREGROUND_DIRECT_MAX 个。
 * 不过关抛 AdminValidationError（路由 400），消息逐个列出名字与原因。
 * 写入只改 interaction.profiles 里 name='full' 的条目的 frontendTools（没有就补一条 {name:'full', mode:'full'}），
 * 其它档位、其它字段原样保留；运行语义（composeForegroundPrompt / 直调执行）不在这里。
 */
import { AdminValidationError } from '@cpmo/protocol';
import { DEFAULT_EVAL_PROFILE_NAMES, type EvalProfileSpec } from './eval-profiles';

/** 日常会话的档位（浏览器会话恒为 full）。 */
export const FOREGROUND_DIRECT_PROFILE = DEFAULT_EVAL_PROFILE_NAMES.full;
/** 直调清单上限（前台工具面每多一个定义都占语音模型的上下文）。 */
export const FOREGROUND_DIRECT_MAX = 32;

const LABEL = '前台直调校验失败';

/** 校验时要问的事实（由 interaction-bridge 从 brain / tool-registry 现取注入，便于单测）。 */
export interface ForegroundDirectProbe {
  /** 是否在任务模型工具面里（brain 工具表注册了它）。 */
  registered(name: string): boolean;
  /** 当前权限档位下调用前是否要先授权；undefined = 授权门缺席（不拦）。 */
  needsAuthorization(name: string): boolean | undefined;
  /** 是否与前台内建 / 已投影到前台的工具同名。 */
  standard(name: string): boolean;
}

/** 入参归一 + 逐个校验，返回要写入的清单（去空白、去重保序）。 */
export function validateForegroundDirectTools(
  input: unknown,
  current: readonly string[],
  probe: ForegroundDirectProbe,
): string[] {
  if (!Array.isArray(input) || input.some((item) => typeof item !== 'string')) {
    throw new AdminValidationError(`${LABEL}：tools 须为字符串数组（工具名，取自 GET /tools/brain）`);
  }
  const tools = [...new Set((input as string[]).map((item) => item.trim()).filter((item) => item !== ''))];
  if (tools.length > FOREGROUND_DIRECT_MAX) {
    throw new AdminValidationError(`${LABEL}：最多 ${FOREGROUND_DIRECT_MAX} 个（收到 ${tools.length} 个）`);
  }
  const existing = new Set(current);
  const problems: string[] = [];
  for (const name of tools) {
    if (probe.needsAuthorization(name) === true) {
      problems.push(`${name}：当前权限档位下调用前要先授权，前台直调不经授权卡（先在 设置 › 权限与安全 调整，或移出清单）`);
      continue;
    }
    if (existing.has(name)) continue;
    if (!probe.registered(name)) {
      problems.push(`${name}：不在任务模型工具面里（没有这个工具，或所属 MCP 服务未启用 / 未连上）`);
      continue;
    }
    if (probe.standard(name)) problems.push(`${name}：前台已有同名工具，调用走它自己的分支，直调不会生效`);
  }
  if (problems.length > 0) throw new AdminValidationError(`${LABEL}：${problems.join('；')}`);
  return tools;
}

/** 把清单写进 profiles 里 full 档的条目（同名条目都改；没有就补一条），其它档位与字段原样保留。 */
export function withForegroundDirectTools(profiles: readonly EvalProfileSpec[], tools: readonly string[]): EvalProfileSpec[] {
  let found = false;
  const next = profiles.map((profile) => {
    if (profile.name !== FOREGROUND_DIRECT_PROFILE) return profile;
    found = true;
    return { ...profile, frontendTools: [...tools] };
  });
  return found ? next : [...next, { name: FOREGROUND_DIRECT_PROFILE, mode: 'full', frontendTools: [...tools] }];
}
