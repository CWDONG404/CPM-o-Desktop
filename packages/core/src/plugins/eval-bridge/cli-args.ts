/**
 * eval-bridge 子命令参数（`cpm-harness eval-bridge --url <wss> [--session <id>] [--reconnect|--no-reconnect]
 * [--protocol <p>] [--profile <name>] [--config <file>] [--db <file>]`）。纯函数，便于单测；进程入口在 ../../eval-bridge-cli.ts。
 */

export interface EvalBridgeCliArgs {
  url?: string;
  session?: string;
  reconnect?: boolean;
  configFile?: string;
  dbFile?: string;
  /** --protocol eval_bridge_v1|o5_semantic_v3|gpt_live。 */
  protocol?: string;
  /** --profile <档位名>。 */
  profile?: string;
  help: boolean;
  errors: string[];
}

export const EVAL_BRIDGE_USAGE = [
  '用法：cpm-harness eval-bridge --url <wss://…/bridge/v1/sessions/<token>> [--session <id>] [--reconnect|--no-reconnect]',
  '                              [--protocol eval_bridge_v1|o5_semantic_v3|gpt_live] [--profile <档位名>]',
  '                              [--config <config.json>] [--db <harness.db>]',
  '作为外部评测 harness 的被评测 Agent 反连平台：从平台收用户音频，把模型音频 / 回合边界 / 转写 / 工具调用 / 内部耗时上报。',
  '环境变量（命令行参数优先）：CPM_EVAL_BRIDGE_URL、CPM_EVAL_SESSION_ID、CPM_EVAL_TOOL_GATEWAY_URL、CPM_EVAL_BRIDGE_RECONNECT=1、',
  'CPM_EVAL_PROTOCOL、CPM_EVAL_PROFILE；CPMO_MODE=eval-bridge（旧名 CPM_HARNESS_MODE 仍识别）与本子命令等价。',
  '配置文件键：evalBridge.{enabled,url,sessionId,inRate,outRate,frameMs,reconnect,protocol,profile}。',
  '--protocol：eval_bridge_v1（默认）照旧；o5_semantic_v3 / gpt_live = ready 之后本连接切为对应协议，harness 当服务端（隧道模式）。',
  '退出码：0 平台正常结束（control close → bye / session.close → session.closed）；1 会话致命错误；2 参数 / 依赖缺失 / 未知档位；3 连接断开且未能重连。',
].join('\n');

const VALUE_FLAGS: Record<string, keyof Pick<EvalBridgeCliArgs, 'url' | 'session' | 'configFile' | 'dbFile' | 'protocol' | 'profile'>> = {
  '--url': 'url',
  '--session': 'session',
  '--config': 'configFile',
  '--db': 'dbFile',
  '--protocol': 'protocol',
  '--profile': 'profile',
};

export function parseEvalBridgeArgs(argv: readonly string[]): EvalBridgeCliArgs {
  const args: EvalBridgeCliArgs = { help: false, errors: [] };
  const tokens = [...argv];
  // 经 admin-server 入口转过来时 argv 可能还带着子命令名
  if (tokens[0] === 'eval-bridge') tokens.shift();
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === '-h' || token === '--help') {
      args.help = true;
      continue;
    }
    if (token === '--reconnect') {
      args.reconnect = true;
      continue;
    }
    if (token === '--no-reconnect') {
      args.reconnect = false;
      continue;
    }
    const eq = token.indexOf('=');
    const flag = eq >= 0 ? token.slice(0, eq) : token;
    const field = VALUE_FLAGS[flag];
    if (field === undefined) {
      args.errors.push(`不认识的参数：${token}`);
      continue;
    }
    let value: string | undefined;
    if (eq >= 0) value = token.slice(eq + 1);
    else {
      value = tokens[i + 1];
      i += 1;
    }
    if (value === undefined || value === '' || value.startsWith('--')) {
      args.errors.push(`${flag} 缺少取值`);
      if (value !== undefined && value.startsWith('--')) i -= 1;
      continue;
    }
    args[field] = value;
  }
  return args;
}
