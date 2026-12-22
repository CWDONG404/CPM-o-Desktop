import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CALCULATE_TOOL_DEFINITION,
  createCalculateTool,
  probeCalculateRuntime,
  resolveCalculatePython,
  resolveCalculateScript,
  resolvesToMacPythonStub,
} from '../src/plugins/brain/calculate-tool';
import { BrainToolExecutor } from '../src/plugins/brain/tools';
import relativedeltaFixture from './fixtures/calculate-relativedelta-cases.json';

const roots: string[] = [];
const savedSecret = process.env.CPM_CALCULATE_TEST_SECRET;

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  if (savedSecret === undefined) delete process.env.CPM_CALCULATE_TEST_SECRET;
  else process.env.CPM_CALCULATE_TEST_SECRET = savedSecret;
});

function pythonScript(source: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-calculate-test-'));
  roots.push(root);
  const script = path.join(root, 'worker.py');
  fs.writeFileSync(script, source);
  return script;
}

const context = { taskId: 'calculate-test' };

describe('calculate builtin tool', () => {
  it('uses the checked-in calculate contract and resolves the adjacent development worker', () => {
    expect(CALCULATE_TOOL_DEFINITION.function.name).toBe('calculate');
    expect(CALCULATE_TOOL_DEFINITION.function.parameters).toMatchObject({
      type: 'object',
      required: ['expression'],
      additionalProperties: false,
    });
    expect(resolveCalculateScript()).toMatch(/plugins[\\/]brain[\\/]calculate-worker\.py$/);
  });

  it('executes the real adjacent calculate implementation', async () => {
    const tool = createCalculateTool();
    const response = JSON.parse((await tool.execute({ expression: '1280 * 0.85' }, context)).spoken);
    expect(response).toEqual({
      ok: true,
      result: { type: 'number', value: '1088', display: '1088', approximate: false },
    });
  });

  it.each([
    ['datetime.datetime.now(zoneinfo.ZoneInfo("Asia/Shanghai"))', 'datetime'],
    ['datetime.date(2026,1,31) + relativedelta(months=1)', 'date'],
    [
      'datetime.datetime(2026,3,7,12,0,tzinfo=zoneinfo.ZoneInfo("America/New_York")) + relativedelta(days=1)',
      'datetime',
    ],
    [
      'datetime.datetime(2026,9,10,9,0,tzinfo=zoneinfo.ZoneInfo("Asia/Shanghai")).astimezone(zoneinfo.ZoneInfo("America/New_York"))',
      'datetime',
    ],
    ['datetime.date(2026,9,10) - datetime.date(2026,9,3)', 'duration'],
    ['relativedelta(datetime.date(2026,9,10), datetime.date(1995,3,20))', 'relative_duration'],
  ])('supports the documented date/time expression %s', async (expression, resultType) => {
    const tool = createCalculateTool();
    const response = JSON.parse((await tool.execute({ expression }, context)).spoken);
    expect(response.ok).toBe(true);
    expect(response.result.type).toBe(resultType);
  });

  it('preserves wall-clock time across DST and reports the converted timezone', async () => {
    const tool = createCalculateTool();
    const dst = JSON.parse(
      (
        await tool.execute(
          {
            expression:
              'datetime.datetime(2026,3,7,12,0,tzinfo=zoneinfo.ZoneInfo("America/New_York")) + relativedelta(days=1)',
          },
          context,
        )
      ).spoken,
    );
    expect(dst.result).toMatchObject({
      type: 'datetime',
      iso: '2026-03-08T12:00:00-04:00',
      timezone: 'America/New_York',
      utc_offset: '-04:00',
      time: '12:00:00',
    });

    const converted = JSON.parse(
      (
        await tool.execute(
          {
            expression:
              'datetime.datetime(2026,9,10,9,0,tzinfo=zoneinfo.ZoneInfo("Asia/Shanghai")).astimezone(zoneinfo.ZoneInfo("America/New_York"))',
          },
          context,
        )
      ).spoken,
    );
    expect(converted.result).toMatchObject({
      type: 'datetime',
      iso: '2026-09-09T21:00:00-04:00',
      timezone: 'America/New_York',
      utc_offset: '-04:00',
    });
  });

  it('runs each request in a fresh Python process with no inherited secret', async () => {
    process.env.CPM_CALCULATE_TEST_SECRET = 'must-not-reach-worker';
    const script = pythonScript(`
import json
import os
import sys

request = json.load(sys.stdin)
value = str(os.getpid()) if request["expression"] == "state" else "0"
if os.environ.get("CPM_CALCULATE_TEST_SECRET"):
    value = "999"
print(json.dumps({"ok": True, "result": {
    "type": "number", "value": value, "display": value, "approximate": False
}}))
`);
    const tool = createCalculateTool({ python: 'python3', script });
    const first = JSON.parse((await tool.execute({ expression: 'state' }, context)).spoken);
    const second = JSON.parse((await tool.execute({ expression: 'state' }, context)).spoken);
    expect(first.result.value).not.toBe('999');
    expect(second.result.value).not.toBe('999');
    expect(first.result.value).not.toBe(second.result.value);
  });

  it('rejects bad requests before spawning and validates worker responses', async () => {
    const markerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-calculate-marker-'));
    roots.push(markerRoot);
    const marker = path.join(markerRoot, 'started');
    const script = pythonScript(`
import json
from pathlib import Path
import sys

Path(${JSON.stringify(marker)}).write_text("started")
json.load(sys.stdin)
print(json.dumps({"unexpected": True}))
`);
    const tool = createCalculateTool({ python: 'python3', script });
    const badRequest = JSON.parse((await tool.execute({ expression: '1+1', extra: true }, context)).spoken);
    expect(badRequest.error.code).toBe('invalid_request');
    expect(fs.existsSync(marker)).toBe(false);
    const badResponse = JSON.parse((await tool.execute({ expression: '1+1' }, context)).spoken);
    expect(badResponse.error.code).toBe('internal_error');
    expect(fs.existsSync(marker)).toBe(true);
  });

  it('kills a timed-out worker and returns the calculator timeout shape', async () => {
    const script = pythonScript(`
import json
import sys
import time

json.load(sys.stdin)
time.sleep(1)
print("{}")
`);
    const tool = createCalculateTool({ python: 'python3', script, timeoutMs: 20 });
    const response = JSON.parse((await tool.execute({ expression: '1+1' }, context)).spoken);
    expect(response).toEqual({
      ok: false,
      error: { code: 'evaluation_timeout', message: 'Evaluation took too long.' },
    });
  });
});

// ─────────────────────────────────────────────────────────────
// relativedelta 两条路径：python-dateutil（装了就用）与 worker 内置实现（没装时）
// 期望值来自 python-dateutil 2.9.0.post0 的实际输出（fixtures/calculate-relativedelta-cases.json），两条路径必须逐字节一致。
// ─────────────────────────────────────────────────────────────

type WorkerMode = 'builtin' | 'auto';

/** 让 `import dateutil` 一律失败（sys.modules 置 None）再照常跑 worker：模拟没装 python-dateutil 的机器。 */
const FORCE_BUILTIN_BOOTSTRAP =
  "import runpy, sys; sys.modules['dateutil'] = None; sys.argv = sys.argv[1:]; runpy.run_path(sys.argv[0], run_name='__main__')";

/** 直接跑 worker（与 calculate-tool 同样 `python -I`、最小环境），返回解析后的 stdout。 */
function runWorkerDirect(mode: WorkerMode, input: string, extraArgs: string[] = []): unknown {
  const script = resolveCalculateScript();
  const args = mode === 'builtin' ? ['-I', '-c', FORCE_BUILTIN_BOOTSTRAP, script, ...extraArgs] : ['-I', script, ...extraArgs];
  const result = spawnSync(resolveCalculatePython(), args, {
    input,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', PYTHONIOENCODING: 'utf-8' },
    timeout: 10_000,
  });
  return JSON.parse(result.stdout);
}

interface WorkerProbe {
  ok: boolean;
  python: string;
  relativedelta: 'dateutil' | 'builtin';
  dateutil_version: string | null;
}

const autoProbe = runWorkerDirect('auto', '', ['--probe']) as WorkerProbe;
const dateutilInstalled = autoProbe.relativedelta === 'dateutil';
const relativedeltaCases = relativedeltaFixture.cases.map((item) => [item.expression, item.response] as const);

/** 包一层 worker：import dateutil 必失败，再执行真 worker（给 createCalculateTool 的 script 选项用）。 */
function builtinWorkerScript(): string {
  return pythonScript(
    `import runpy, sys\nsys.modules['dateutil'] = None\nsys.argv = [${JSON.stringify(resolveCalculateScript())}] + sys.argv[1:]\nrunpy.run_path(sys.argv[0], run_name='__main__')\n`,
  );
}

describe('calculate relativedelta without python-dateutil', () => {
  it('probe reports the builtin implementation and passes its self-test', () => {
    const probe = runWorkerDirect('builtin', '', ['--probe']) as WorkerProbe;
    expect(probe).toMatchObject({ ok: true, relativedelta: 'builtin', dateutil_version: null });
    expect(probe.python).toMatch(/^3\.\d+\.\d+$/);
  });

  it.each(relativedeltaCases)('builtin: %s', (expression, response) => {
    expect(runWorkerDirect('builtin', JSON.stringify({ expression }))).toEqual(response);
  });

  it('serves the documented relativedelta / weekday expressions through the tool without dateutil', async () => {
    const tool = createCalculateTool({ script: builtinWorkerScript() });
    const monthEnd = JSON.parse((await tool.execute({ expression: 'datetime.date(2026,1,31) + relativedelta(months=1)' }, context)).spoken);
    expect(monthEnd).toMatchObject({ ok: true, result: { type: 'date', iso: '2026-02-28' } });
    const nextMonday = JSON.parse(
      (await tool.execute({ expression: 'datetime.date(2026,10,15) + relativedelta(weekday=MO(+1))' }, context)).spoken,
    );
    expect(nextMonday).toMatchObject({ ok: true, result: { type: 'date', iso: '2026-10-19', weekday_name: 'monday' } });
    const age = JSON.parse(
      (await tool.execute({ expression: 'relativedelta(datetime.date(2026,9,10), datetime.date(1995,3,20))' }, context)).spoken,
    );
    expect(age).toEqual({
      ok: true,
      result: {
        type: 'relative_duration',
        years: 31,
        months: 5,
        days: 21,
        hours: 0,
        minutes: 0,
        seconds: 0,
        display: '31y 5mo 21d',
        anchored: true,
      },
    });
    const dst = JSON.parse(
      (
        await tool.execute(
          { expression: 'datetime.datetime(2026,3,7,12,0,tzinfo=zoneinfo.ZoneInfo("America/New_York")) + relativedelta(days=1)' },
          context,
        )
      ).spoken,
    );
    expect(dst.result).toMatchObject({ type: 'datetime', iso: '2026-03-08T12:00:00-04:00', utc_offset: '-04:00' });
  });
});

describe.skipIf(!dateutilInstalled)('calculate relativedelta with python-dateutil installed', () => {
  it('probe reports python-dateutil', () => {
    expect(autoProbe).toMatchObject({ ok: true, relativedelta: 'dateutil' });
    expect(autoProbe.dateutil_version).toEqual(expect.any(String));
  });

  it.each(relativedeltaCases)('dateutil: %s', (expression, response) => {
    expect(runWorkerDirect('auto', JSON.stringify({ expression }))).toEqual(response);
  });
});

// ─────────────────────────────────────────────────────────────
// 运行环境：macOS 安装桩、解释器起不来、`--probe` 自检与可用性缓存
// ─────────────────────────────────────────────────────────────

describe('calculate runtime availability', () => {
  it('never executes the macOS python3 installer stub and reports it as unavailable', async () => {
    const markerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-calculate-stub-'));
    roots.push(markerRoot);
    const marker = path.join(markerRoot, 'executed');
    const stub = path.join(markerRoot, 'python3');
    fs.writeFileSync(stub, `#!/bin/sh\necho executed > ${JSON.stringify(marker)}\n`);
    fs.chmodSync(stub, 0o755);
    const tool = createCalculateTool({ python: stub, platform: 'darwin', macPythonStub: stub, developerToolsPresent: () => false });
    expect(resolvesToMacPythonStub(stub, { platform: 'darwin', macPythonStub: stub, developerToolsPresent: () => false })).toBe(true);
    const availability = tool.availability?.();
    expect(availability?.status).toBe('unavailable');
    expect(availability?.detail).toContain('安装占位程序');
    const response = JSON.parse((await tool.execute({ expression: '1 + 1' }, context)).spoken);
    expect(response).toEqual({
      ok: false,
      error: {
        code: 'internal_error',
        message: 'The calculator runtime is unavailable: python3 is the macOS developer-tools installer placeholder.',
      },
    });
    await tool.refreshAvailability?.();
    expect(fs.existsSync(marker)).toBe(false);
    // 装了命令行工具（/usr/bin/python3 是真解释器）或不是 macOS：不算安装桩
    expect(resolvesToMacPythonStub(stub, { platform: 'darwin', macPythonStub: stub, developerToolsPresent: () => true })).toBe(false);
    expect(resolvesToMacPythonStub(stub, { platform: 'linux', macPythonStub: stub, developerToolsPresent: () => false })).toBe(false);
  });

  it('says the runtime could not be started when the interpreter is missing', async () => {
    const missing = path.join(os.tmpdir(), 'cpm-calculate-no-such-python', 'python3');
    const tool = createCalculateTool({ python: missing });
    expect(tool.availability?.()).toEqual({ status: 'unavailable', detail: `Python 不可执行：${missing}` });
    const response = JSON.parse((await tool.execute({ expression: '1 + 1' }, context)).spoken);
    expect(response).toEqual({
      ok: false,
      error: { code: 'internal_error', message: 'The calculator runtime could not be started (Python is unavailable).' },
    });
    expect(await probeCalculateRuntime(missing, resolveCalculateScript())).toMatchObject({ status: 'unavailable' });
  });

  it('self-checks the real worker and reports the interpreter and relativedelta implementation', async () => {
    const real = await probeCalculateRuntime(resolveCalculatePython(), resolveCalculateScript());
    expect(real.status).toBe('ok');
    expect(real.detail).toMatch(/^Python 3\.\d+\.\d+（.+）· relativedelta：/);
    expect(real.detail).toContain(dateutilInstalled ? 'python-dateutil' : '内置实现');
    const builtin = await probeCalculateRuntime(resolveCalculatePython(), builtinWorkerScript());
    expect(builtin).toMatchObject({ status: 'ok' });
    expect(builtin.detail).toContain('内置实现（没装 python-dateutil，结果一致）');
  });

  it('turns probe failures into honest unavailable details', async () => {
    const python = resolveCalculatePython();
    const oldPython = pythonScript(`import sys\nsys.stderr.write("ModuleNotFoundError: No module named 'zoneinfo'\\n")\nsys.exit(1)\n`);
    expect(await probeCalculateRuntime(python, oldPython)).toEqual({
      status: 'unavailable',
      detail: `Python 版本过低：${python} 没有 zoneinfo，calculate 需要 Python ≥3.9`,
    });
    const wrong = pythonScript(`import json\nprint(json.dumps({"ok": False, "python": "3.12.1", "relativedelta": "builtin"}))\n`);
    expect((await probeCalculateRuntime(python, wrong)).detail).toContain('日期自检题结果不对');
    const crash = pythonScript(`raise RuntimeError("boom")\n`);
    expect((await probeCalculateRuntime(python, crash)).detail).toContain('RuntimeError: boom');
    const slow = pythonScript(`import time\ntime.sleep(2)\n`);
    expect((await probeCalculateRuntime(python, slow, 50)).detail).toContain('自检超时');
  });

  it('serves the cached self-check from availability and re-probes after it expires', async () => {
    let now = 1_000;
    const counterRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-calculate-count-'));
    roots.push(counterRoot);
    const counter = path.join(counterRoot, 'runs');
    const runs = (): number => (fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0);
    const script = pythonScript(
      `import json\nfrom pathlib import Path\np = Path(${JSON.stringify(counter)})\np.write_text(str(int(p.read_text()) + 1 if p.exists() else 1))\n` +
        `print(json.dumps({"ok": True, "python": "3.12.9", "relativedelta": "builtin", "dateutil_version": None}))\n`,
    );
    const tool = createCalculateTool({ script, now: () => now });
    // 从没测过：先按可用报「自检中」，同时在后台起第一次自检；紧跟着的 refreshAvailability 共用这一次
    expect(tool.availability?.()).toEqual({ status: 'ok', detail: '独立 Python 进程；每次调用后销毁（运行环境自检中）' });
    await tool.refreshAvailability?.();
    expect(runs()).toBe(1);
    const probed = tool.availability?.();
    expect(probed?.status).toBe('ok');
    expect(probed?.detail).toContain('Python 3.12.9');
    expect(probed?.detail).toContain('内置实现');
    // 有效期内反复读不再起进程
    tool.availability?.();
    tool.availability?.();
    expect(runs()).toBe(1);
    // 过了 5 分钟：读到的先是旧值，后台重测一次（refreshAvailability 共用这次，不另起）
    now += 6 * 60_000;
    expect(tool.availability?.()?.detail).toContain('Python 3.12.9');
    await tool.refreshAvailability?.();
    expect(runs()).toBe(2);
  });

  it('self-check never rejects even when the temp directory is unusable, and refreshes at most every 20 s', async () => {
    const savedTmp = process.env.TMPDIR;
    process.env.TMPDIR = path.join(os.tmpdir(), 'cpm-calculate-no-such-tmp', 'nested');
    try {
      const probe = await probeCalculateRuntime(resolveCalculatePython(), resolveCalculateScript());
      expect(probe.status).toBe('unavailable');
      expect(probe.detail).toContain('临时目录');
      const tool = createCalculateTool();
      expect(() => tool.availability?.()).not.toThrow();
      await expect(tool.refreshAvailability?.()).resolves.toBeUndefined();
      expect(tool.availability?.()?.detail).toContain('临时目录');
    } finally {
      if (savedTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = savedTmp;
    }

    let now = 5_000;
    const counterRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-calculate-count-'));
    roots.push(counterRoot);
    const counter = path.join(counterRoot, 'runs');
    const runs = (): number => (fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0);
    const script = pythonScript(
      `import json\nfrom pathlib import Path\np = Path(${JSON.stringify(counter)})\np.write_text(str(int(p.read_text()) + 1 if p.exists() else 1))\n` +
        `print(json.dumps({"ok": True, "python": "3.12.9", "relativedelta": "builtin", "dateutil_version": None}))\n`,
    );
    const tool = createCalculateTool({ script, now: () => now });
    await tool.refreshAvailability?.();
    await tool.refreshAvailability?.();
    expect(runs()).toBe(1);
    now += 21_000;
    await tool.refreshAvailability?.();
    expect(runs()).toBe(2);
  });

  it('lets the executor refresh every self-checking tool without rejecting', async () => {
    const executor = new BrainToolExecutor();
    let refreshed = 0;
    executor.register({
      definition: { type: 'function', function: { name: 'flaky_probe', parameters: { type: 'object' } } },
      availability: () => ({ status: 'ok', detail: refreshed > 0 ? '已自检' : '未自检' }),
      refreshAvailability: async () => {
        refreshed += 1;
        throw new Error('probe crashed');
      },
      execute: async () => ({ spoken: '' }),
    });
    executor.register({
      definition: { type: 'function', function: { name: 'plain', parameters: { type: 'object' } } },
      execute: async () => ({ spoken: '' }),
    });
    await expect(executor.refreshAvailability()).resolves.toBeUndefined();
    expect(refreshed).toBe(1);
    expect(executor.listTools().find((tool) => tool.name === 'flaky_probe')?.availability.detail).toBe('已自检');
    // 开关闸关掉的工具：工具表报「已停用」，runtimeAvailability 仍给工具自己报的运行环境
    executor.setGate((name) => (name === 'flaky_probe' ? { enabled: false, switchKey: 'flakyEnabled' } : undefined));
    expect(executor.listTools().find((tool) => tool.name === 'flaky_probe')?.availability.status).toBe('disabled');
    expect(executor.runtimeAvailability('flaky_probe')).toEqual({ status: 'ok', detail: '已自检' });
    expect(executor.runtimeAvailability('plain')).toEqual({ status: 'ok', detail: '已注册' });
    expect(executor.runtimeAvailability('missing')).toBeUndefined();
  });
});
