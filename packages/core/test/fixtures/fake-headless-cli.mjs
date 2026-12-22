/**
 * 测试替身：一次性无头 CLI（codex exec --json 形状为主）。只给 agent-runner 测试用。
 *
 * - 启动参数、选定的环境变量、stdin 全文（FAKE_READ_STDIN=1 时读到 EOF）写入 FAKE_LOG（JSON）；
 * - 场景 FAKE_SCENARIO：codex-ok（thread.started → agent_message 回显任务 → turn.completed）、slow（睡 FAKE_SLEEP_MS 再输出）、
 *   fail（stderr 报错 + 退出码 2）、long-output（超长 agent_message）。
 */
import { writeFileSync } from 'node:fs';

const env = process.env;
const scenario = env.FAKE_SCENARIO ?? 'codex-ok';
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);

async function readStdin() {
  if (env.FAKE_READ_STDIN !== '1') return '';
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

const stdin = await readStdin();
if (env.FAKE_LOG) {
  const picked = Object.fromEntries((env.FAKE_ECHO_ENV ?? '').split(',').filter(Boolean).map((name) => [name, env[name] ?? null]));
  writeFileSync(env.FAKE_LOG, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: picked, stdin }));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
switch (scenario) {
  case 'slow':
    await sleep(Number(env.FAKE_SLEEP_MS ?? '500'));
    send({ type: 'thread.started', thread_id: 'th_slow' });
    send({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: `slow done: ${env.FAKE_TAG ?? ''}` } });
    send({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
    break;
  case 'fail':
    process.stderr.write('fatal: model not configured\n');
    process.exit(2);
    break;
  case 'long-output':
    send({ type: 'thread.started', thread_id: 'th_long' });
    send({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: `开头。${'长'.repeat(9000)}。结尾结论` } });
    send({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
    break;
  default:
    send({ type: 'thread.started', thread_id: 'th_fake_1' });
    send({ type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'ls', aggregated_output: '', status: 'in_progress' } });
    send({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'ls', aggregated_output: 'a.txt', exit_code: 0, status: 'completed' } });
    send({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: `收到任务：${stdin.trim()}` } });
    send({ type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 3 } });
}
