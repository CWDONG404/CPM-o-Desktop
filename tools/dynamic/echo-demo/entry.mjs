// echo-demo —— 动态工具示例：stdin 读参数 JSON，原样回显到 stdout。
let raw = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) raw += chunk;
let params = {};
try {
  params = raw.trim() === '' ? {} : JSON.parse(raw);
} catch (error) {
  process.stderr.write(`参数不是合法 JSON：${String(error)}`);
  process.exit(1);
}
process.stdout.write(JSON.stringify({ echo: params }));
