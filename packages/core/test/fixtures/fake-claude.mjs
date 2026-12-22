/**
 * 测试替身：模拟 `claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool stdio`
 * 的双向控制协议（消息形状照 @anthropic-ai/claude-agent-sdk 0.3.286）。只给 agent-runner 测试用。
 *
 * 场景 FAKE_CLAUDE_SCENARIO：
 * - tools：init → 文本 → can_use_tool(Bash) → can_use_tool(Edit 工作区内) → can_use_tool(AskUserQuestion) → result（汇总各决定）；
 * - hang：init → 拉起孙进程（pid 写 FAKE_CLAUDE_PIDFILE）→ 挂着，收到 interrupt 控制请求后回 error result；
 * - cancel-request：发 can_use_tool 后撤回（control_cancel_request），再报告撤回的请求有没有收到答复；
 * - safety：一个带 decision_reason_type=safetyCheck 的 can_use_tool（改 .claude/settings.json）+ 一个普通的工作区内 Edit。
 * 收到的每条 stdin 消息（及启动参数）追加写入 FAKE_CLAUDE_LOG（JSONL）。
 */
import { spawn } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const env = process.env;
const scenario = env.FAKE_CLAUDE_SCENARIO ?? 'tools';
const log = (entry) => {
  if (env.FAKE_CLAUDE_LOG) appendFileSync(env.FAKE_CLAUDE_LOG, `${JSON.stringify(entry)}\n`);
};
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const waiting = new Map();
let nextId = 1;
const responses = new Map();

log({ argv: process.argv.slice(2), cwd: process.cwd() });

function canUseTool(toolName, input) {
  const requestId = `req_${nextId++}`;
  send({ type: 'control_request', request_id: requestId, request: { subtype: 'can_use_tool', tool_name: toolName, input, tool_use_id: `tu_${requestId}` } });
  return { requestId, response: new Promise((resolve) => waiting.set(requestId, resolve)) };
}

function canUseToolWith(toolName, input, extra) {
  const requestId = `req_${nextId++}`;
  send({ type: 'control_request', request_id: requestId, request: { subtype: 'can_use_tool', tool_name: toolName, input, tool_use_id: `tu_${requestId}`, ...extra } });
  return { requestId, response: new Promise((resolve) => waiting.set(requestId, resolve)) };
}

function result(text, extra = {}) {
  send({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: 'sess-fake-1', total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5 }, ...extra });
}

async function onUserMessage() {
  send({ type: 'system', subtype: 'init', session_id: 'sess-fake-1', tools: ['Bash', 'Edit', 'AskUserQuestion'] });
  send({ type: 'assistant', message: { content: [{ type: 'text', text: '开始干活' }] }, parent_tool_use_id: null, session_id: 'sess-fake-1' });
  if (scenario === 'tools') {
    const bash = await canUseTool('Bash', { command: 'npm test', description: '跑测试' }).response;
    const edit = await canUseTool('Edit', { file_path: path.join(process.cwd(), 'a.txt'), old_string: 'a', new_string: 'b' }).response;
    const ask = await canUseTool('AskUserQuestion', {
      questions: [{ question: '用哪个数据库？', header: '数据库', multiSelect: false, options: [{ label: 'PostgreSQL', description: '稳' }, { label: 'SQLite', description: '轻' }] }],
    }).response;
    const summary = {
      bash: bash.response?.behavior,
      bashToolUseID: bash.response?.toolUseID,
      bashMessage: bash.response?.message,
      edit: edit.response?.behavior,
      ask: ask.response?.behavior,
      answers: ask.response?.updatedInput?.answers,
      annotations: ask.response?.updatedInput?.annotations,
      askMessage: ask.response?.message,
    };
    result(JSON.stringify(summary));
    return;
  }
  if (scenario === 'hang') {
    const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    if (env.FAKE_CLAUDE_PIDFILE) writeFileSync(env.FAKE_CLAUDE_PIDFILE, String(grandchild.pid));
    send({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu_long', name: 'Bash', input: { command: 'sleep 999' } }] }, parent_tool_use_id: null });
    return; // 等 interrupt
  }
  if (scenario === 'safety') {
    // Claude 自己标了要人工确认的写入（acceptEdits 下改 .claude/settings.json 会走 safetyCheck）
    const flagged = await canUseToolWith('Edit', { file_path: path.join(process.cwd(), '.claude', 'settings.json'), old_string: 'a', new_string: 'b' }, {
      decision_reason_type: 'safetyCheck',
      decision_reason: 'Claude requested permissions to edit .claude/settings.json which is a sensitive file.',
      classifier_approvable: true,
    }).response;
    const plain = await canUseTool('Edit', { file_path: path.join(process.cwd(), 'b.txt'), old_string: 'a', new_string: 'b' }).response;
    result(JSON.stringify({ flagged: flagged.response?.behavior, plain: plain.response?.behavior }));
    return;
  }
  if (scenario === 'cancel-request') {
    const { requestId } = canUseTool('Bash', { command: 'rm -rf build' });
    setTimeout(() => send({ type: 'control_cancel_request', request_id: requestId }), 150);
    setTimeout(() => result(JSON.stringify({ answeredAfterCancel: responses.has(requestId) })), 900);
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (line === '') continue;
    const msg = JSON.parse(line);
    log(msg);
    if (msg.type === 'control_request') {
      const subtype = msg.request?.subtype;
      send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: subtype === 'interrupt' ? { still_queued: [] } : { commands: [] } } });
      if (subtype === 'interrupt' && scenario === 'hang') {
        send({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['interrupted'], session_id: 'sess-fake-1' });
      }
    } else if (msg.type === 'control_response') {
      const id = msg.response?.request_id;
      responses.set(id, msg.response);
      const resolve = waiting.get(id);
      waiting.delete(id);
      resolve?.(msg.response);
    } else if (msg.type === 'user') {
      void onUserMessage();
    }
  }
});
process.stdin.on('end', () => process.exit(0));
