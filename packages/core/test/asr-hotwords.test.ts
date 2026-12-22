/**
 * 专有名词纠错（asr.hotwordCorrections）：匹配规则（不区分大小写、空白可有可无、中英混排、英文边界、不连环替换、
 * 不误伤单独的 cloud / code）、正则条目、ASR 定稿（本机 / 外部服务）与临时字、流水账、设置页 / 配置文件覆盖、
 * 前台 delegate_task 原话纠错（改前原话进上下文）。全部离线（假引擎 / fetch 替身）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as traceLogPlugin from '../src/plugins/trace-log';
import * as asrPlugin from '../src/plugins/asr';
import { asrConfigSpec } from '../src/plugins/asr';
import { correctHotwords, DEFAULT_HOTWORD_CORRECTIONS, HotwordTable, literalPattern } from '../src/plugins/asr/hotwords';
import { correctDelegationText, DELEGATE_HOTWORD_NOTE_PREFIX } from '../src/plugins/interaction-bridge/delegate-hotwords';
import { fakeEngine, fakeStreamingEngine, installFakeModel, tick } from './fixtures/asr-harness';

const contexts: Context[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const fix = (text: string): string => correctHotwords(text).text;

describe('匹配规则（默认表）', () => {
  it('不区分大小写、空白可有可无：cloud code / CloudCode / CLOUD  CODE → Claude Code；CloudX / cloud x / code X → Codex', () => {
    for (const heard of ['cloud code', 'CloudCode', 'CLOUD  CODE', 'Cloud Code', 'cloudcode']) expect(fix(heard)).toBe('Claude Code');
    for (const heard of ['CloudX', 'cloud x', 'Cloud X', 'code X', 'code x', 'codeX']) expect(fix(heard)).toBe('Codex');
    expect(fix('open code 和 open hands')).toBe('OpenCode 和 OpenHands');
    expect(fix('OpenCode')).toBe('OpenCode');
    expect(correctHotwords('Codex 已经对了').hits).toEqual([]); // 原文已等于 to：不算替换
  });

  it('中英混排：用户反馈的原句都能纠回来；中文误听里插空白也认', () => {
    expect(fix('查询CloudX当前正在运行的任务数量')).toBe('查询Codex当前正在运行的任务数量');
    expect(fix('查询后台 CloudCode 现在有多少在执行的任务')).toBe('查询后台 Claude Code 现在有多少在执行的任务');
    expect(fix('后台的cloud code和code X有几个任务')).toBe('后台的Claude Code和Codex有几个任务');
    expect(fix('我用克劳德扣的写代码，再让扣得克斯和寇德克斯检查')).toBe('我用Claude Code写代码，再让Codex和Codex检查');
    expect(fix('克劳德 扣的')).toBe('Claude Code');
    expect(fix('问问格罗克')).toBe('问问Grok');
  });

  it('不误伤：单独的 cloud / code、英文词的一部分、真实英文词 codecs、人名「克劳德」都不动；不连环替换', () => {
    for (const text of ['cloud', 'code', 'cloud storage 和 source code', 'the cloud codes', 'barcode x', 'decode X', 'audio codecs', '克劳德·莫奈的画', 'icloud code']) {
      expect(correctHotwords(text)).toEqual({ text, hits: [] });
    }
    // 同一位置长的优先、替换出来的字不再参与匹配：不会变成「Claude Codex」
    expect(fix('cloud code X')).toBe('Claude Code X');
  });

  it('正则条目：不区分大小写、to 里可用 $1 / $<name>；编译不过或能匹配空串的跳过；清空 = 不纠错', () => {
    const table = new HotwordTable([
      { from: '(\\d+)号档位', to: '档位$1', regex: true },
      { from: 'open\\s*claw', to: 'OpenClaw', regex: true },
      { from: '(?<who>codex)哥', to: '$<who>', regex: true },
      { from: '([', to: 'x', regex: true },
      { from: 'a*', to: 'x', regex: true },
    ]);
    expect(table.size).toBe(3);
    expect(table.apply('切到3号档位，用 OPEN CLAW，问codex哥').text).toBe('切到档位3，用 OpenClaw，问codex');
    expect(new HotwordTable([]).apply('cloud code').text).toBe('cloud code');
    expect(literalPattern('  ')).toBeUndefined();
  });

  it('默认表只收多词组合与专有误听', () => {
    const froms = DEFAULT_HOTWORD_CORRECTIONS.map((entry) => entry.from.toLowerCase());
    expect(froms).toEqual(expect.arrayContaining(['cloud code', 'cloudx', 'code x', '扣得克斯', '寇德克斯', 'open code', 'open hands', '格罗克', '克劳德扣的']));
    for (const bare of ['cloud', 'code', 'codecs', '克劳德']) expect(froms).not.toContain(bare);
  });

  it('配置校验：正则编译不过 / 能匹配空串、from 为空一律拒收', () => {
    const field = asrConfigSpec.schema.shape.hotwordCorrections;
    expect(field.safeParse([{ from: 'cloud code', to: 'Claude Code' }]).success).toBe(true);
    expect(field.safeParse([{ from: '([', to: 'x', regex: true }]).success).toBe(false);
    expect(field.safeParse([{ from: 'a*', to: 'x', regex: true }]).success).toBe(false);
    expect(field.safeParse([{ from: '  ', to: 'x' }]).success).toBe(false);
  });
});

async function asrContext(options: asrPlugin.AsrPluginConfig & { configFile?: string } = {}): Promise<{ ctx: Context; traceDir: string }> {
  const traceDir = tempDir('cpm-hotword-trace-');
  const { configFile, ...pluginConfig } = options;
  const ctx = new Context();
  if (configFile !== undefined) ctx.configFile = configFile;
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  await ctx.start();
  ctx.plugin(configCenterPlugin);
  await tick();
  ctx.plugin(traceLogPlugin, { dir: traceDir });
  ctx.configCenter.set('developer', 'enabled', true);
  ctx.plugin(asrPlugin, { modelsRoot: path.join(tempDir('cpm-hotword-models-'), 'asr'), autoDownload: false, totalMemoryBytes: 32 * 1024 ** 3, ...pluginConfig });
  await tick();
  contexts.push(ctx);
  return { ctx, traceDir };
}

function traceEntries(dir: string, kind: string): Array<{ kind: string; summary: string; data?: Record<string, unknown> }> {
  return fs
    .readdirSync(dir)
    .flatMap((file) => fs.readFileSync(path.join(dir, file), 'utf8').trim().split('\n'))
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as { kind: string; summary: string; data?: Record<string, unknown> })
    .filter((entry) => entry.kind === kind);
}

function wav(): string {
  const file = path.join(tempDir('cpm-hotword-wav-'), 'probe.wav');
  fs.writeFileSync(file, Buffer.alloc(64));
  return file;
}

describe('ASR 输出', () => {
  it('本机定稿：规整之后再纠错，记一条流水账（原文 / 改后 / 命中）', async () => {
    const { ctx, traceDir } = await asrContext({ localEngine: fakeEngine(['后台的 cloud code 有1个任务吗', '今天天气很好']) });
    expect(await ctx.asr.transcribe(wav())).toBe('后台的 Claude Code 有一个任务吗');
    expect(await ctx.asr.transcribe(wav())).toBe('今天天气很好');
    const entries = traceEntries(traceDir, 'asr.hotword');
    expect(entries).toHaveLength(1);
    expect(entries[0]?.summary).toBe('语音转写纠错（定稿）：「cloud code」→「Claude Code」');
    expect(entries[0]?.data).toMatchObject({ stage: 'final', before: '后台的 cloud code 有一个任务吗', after: '后台的 Claude Code 有一个任务吗', hits: [{ from: 'cloud code', matched: 'cloud code', to: 'Claude Code' }] });
  });

  it('外部服务定稿同样纠错', async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ text: '查一下CloudX的任务' }), { status: 200 })) as unknown as typeof fetch;
    const { ctx } = await asrContext({ fetchImpl, localEngine: fakeEngine() });
    ctx.configCenter.setMany('asr', { provider: 'remote', endpoint: 'http://asr.local/v1', apiKey: 'sk-test-123' });
    expect(await ctx.asr.transcribe(wav())).toBe('查一下Codex的任务');
  });

  it('临时字：每次下发的临时全文都纠错，同一段同一个替换只记一次流水账', async () => {
    const modelsRoot = path.join(tempDir('cpm-hotword-stream-'), 'asr');
    installFakeModel(modelsRoot, 'sensevoice-small');
    installFakeModel(modelsRoot, 'zipformer-ctc-small-zh');
    const streaming = fakeStreamingEngine();
    const { ctx, traceDir } = await asrContext({ localEngine: fakeEngine(), streamingEngine: streaming, modelsRoot });
    // 假流式引擎吐「临时<字节数>」：把表换成认这个的，验证接线
    ctx.configCenter.set('asr', 'hotwordCorrections', [{ from: '临时(\\d+)', to: 'cloud code $1', regex: true }, { from: 'cloud code', to: 'Claude Code' }]);
    const seen: string[] = [];
    expect(ctx.asr.streamBegin('utt-1', new Uint8Array(4), (text) => seen.push(text))).toBe(true);
    ctx.asr.streamAudio('utt-1', new Uint8Array(2));
    ctx.asr.streamAudio('utt-1', new Uint8Array(2));
    expect(seen).toEqual(['cloud code 4', 'cloud code 6', 'cloud code 8']); // 正则改出来的字不再被下一条字面条目连环改
    const entries = traceEntries(traceDir, 'asr.hotword');
    expect(entries.map((entry) => entry.data?.stage)).toEqual(['partial', 'partial', 'partial']); // 每次 matched 不同（临时4 / 6 / 8）
    ctx.configCenter.set('asr', 'hotwordCorrections', [{ from: '临时', to: '暂定' }]);
    ctx.asr.streamAudio('utt-1', new Uint8Array(2));
    ctx.asr.streamAudio('utt-1', new Uint8Array(2));
    expect(seen.slice(-2)).toEqual(['暂定10', '暂定12']);
    expect(traceEntries(traceDir, 'asr.hotword')).toHaveLength(4); // 「临时→暂定」这一段只记一次
  });

  it('配置文件覆盖默认表（文件优先）；设置页清空 = 不纠错（热生效）', async () => {
    const file = path.join(tempDir('cpm-hotword-cfg-'), 'config.json');
    fs.writeFileSync(file, JSON.stringify({ asr: { hotwordCorrections: [{ from: 'open claw', to: 'OpenClaw' }] } }));
    const fromFile = await asrContext({ localEngine: fakeEngine(['用 open claw 和 cloud code']), configFile: file });
    expect(await fromFile.ctx.asr.transcribe(wav())).toBe('用 OpenClaw 和 cloud code');
    const { ctx } = await asrContext({ localEngine: fakeEngine(['cloud code', 'cloud code']) });
    expect(await ctx.asr.transcribe(wav())).toBe('Claude Code');
    ctx.configCenter.set('asr', 'hotwordCorrections', []);
    expect(await ctx.asr.transcribe(wav())).toBe('cloud code');
  });
});

describe('前台 delegate_task 原话', () => {
  it('交给后台前按同一张表纠错：改前原话作为一条上下文附上、记流水账；没命中原样交出', async () => {
    const { ctx, traceDir } = await asrContext({ localEngine: fakeEngine() });
    const delegated = correctDelegationText(
      { request: '查询 CloudX 当前正在运行的任务数量', context: [{ role: 'user', content: '更早的话' }] },
      { config: ctx.configCenter, traceLog: ctx.traceLog, sessionId: 'sess-1', toolCallId: 'call-1' },
    );
    expect(delegated.request).toBe('查询 Codex 当前正在运行的任务数量');
    expect(delegated.context?.[0]).toEqual({ role: 'user', content: '更早的话' });
    expect(delegated.context?.[1]?.content).toBe(`${DELEGATE_HOTWORD_NOTE_PREFIX}前台交来的原话按专有名词纠错表改过：「CloudX」→「Codex」（多半是语音误听）。改前的原话：查询 CloudX 当前正在运行的任务数量`);
    const entries = traceEntries(traceDir, 'interaction.hotword');
    expect(entries).toHaveLength(1);
    expect(entries[0]?.data).toMatchObject({ sessionId: 'sess-1', toolCallId: 'call-1', before: '查询 CloudX 当前正在运行的任务数量', after: '查询 Codex 当前正在运行的任务数量' });
    const untouched = { request: '帮我订明天的会议室' };
    expect(correctDelegationText(untouched, { config: ctx.configCenter, toolCallId: 'call-2' })).toBe(untouched);
    // 设置页改表热生效；没有配置中心（asr 不在）用默认表
    ctx.configCenter.set('asr', 'hotwordCorrections', []);
    expect(correctDelegationText({ request: 'CloudX 呢' }, { config: ctx.configCenter, toolCallId: 'call-3' }).request).toBe('CloudX 呢');
    expect(correctDelegationText({ request: 'CloudX 呢' }, { toolCallId: 'call-4' }).request).toBe('Codex 呢');
  });
});
