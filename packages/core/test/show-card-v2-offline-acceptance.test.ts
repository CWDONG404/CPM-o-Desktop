import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Ajv from 'ajv';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import {
  SHOW_CARD_TOOL_DEFINITION,
  type InteractionServerMessage,
  type O5ClientEvent,
} from '@cpmo/protocol';
import casesDocument from '../../protocol/test-fixtures/show-card-v2-offline-cases.json';
import examplesDocument from '../../protocol/test-fixtures/show-card-v2-examples.json';
import mappingDocument from '../../protocol/test-fixtures/show-card-v2-mapping.json';
import schemaDocument from '../../protocol/test-fixtures/show-card-v2-schema.json';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as metricsPlugin from '../src/plugins/metrics';
import * as forkPlugin from '../src/plugins/fork';
import * as taskSessionPlugin from '../src/plugins/task-session';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import * as brainPlugin from '../src/plugins/brain';
import * as bridgePlugin from '../src/plugins/interaction-bridge';
import type { LlmClient } from '../src/plugins/brain';

interface FixtureCase {
  id: string;
  label?: string;
  category?: string;
  toolName: string;
  arguments?: unknown;
  argumentsRaw?: string;
}

interface AcceptanceRow {
  id: string;
  category: string;
  expectedTool: string;
  actualTool: string;
  schema: string;
  dispatch: string;
  render: string;
  conclusion: 'PASS' | 'FAIL';
}

const ROOT = path.resolve(__dirname, '../../..');
const OUTPUT_DIR = path.join(ROOT, 'artifacts/show-card-v2-offline');
const legalCases = casesDocument.legal as FixtureCase[];
const invalidCases = casesDocument.invalid as FixtureCase[];
const rows: AcceptanceRow[] = [];

const tick = () => new Promise((resolve) => setImmediate(resolve));

let ctx: Context;
let messages: InteractionServerMessage[];
let outbound: O5ClientEvent[];
let tempDir: string;
let llmCalls = 0;

const forbiddenRealLlm: LlmClient = {
  chat: async () => {
    llmCalls += 1;
    throw new Error('offline acceptance must not call an LLM');
  },
};

const ajv = new Ajv({ allErrors: true, strict: false });
const validateArguments = ajv.compile(SHOW_CARD_TOOL_DEFINITION.function.parameters);

function argsRaw(testCase: FixtureCase): string {
  return testCase.argumentsRaw ?? JSON.stringify(testCase.arguments);
}

function resultFor(toolCallId: string): Extract<O5ClientEvent, { type: 'input.tool_result' }> | undefined {
  return outbound.find(
    (event): event is Extract<O5ClientEvent, { type: 'input.tool_result' }> =>
      event.type === 'input.tool_result' && event.tool_call_id === toolCallId,
  );
}

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'show-card-v2-offline-'));
  ctx = new Context();
  ctx.plugin(SqliteService, { path: path.join(tempDir, 'acceptance.db') });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'ws://o5.invalid/v1/realtime'); // 连接由测试注入，端点只需「已配置」
  ctx.plugin(metricsPlugin);
  ctx.plugin(forkPlugin);
  ctx.plugin(taskSessionPlugin);
  ctx.plugin(o5AdapterPlugin);
  ctx.plugin(brainPlugin, { llm: forbiddenRealLlm });
  ctx.plugin(bridgePlugin, { connect: async () => {} });
  await tick();

  messages = [];
  outbound = [];
  const duplex = ctx.interactionBridge.createDuplex();
  duplex.onMessage((message) => messages.push(message));
  duplex.start();
  duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: true, fc: true } });
  await tick();
  ctx.o5.ws.onOutbound((event) => outbound.push(event));
});

afterAll(async () => {
  expect(llmCalls).toBe(0);
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUTPUT_DIR, 'core-results.json'), `${JSON.stringify(rows, null, 2)}\n`);
  await ctx.stop();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('show_card v2 offline acceptance inputs', () => {
  it('uses the supplied schema fixture as the exact source of truth', () => {
    // 2026-10-16 起默认定义只有 card 一入参（六型卡片）；contentBlockEnabled 打开时另换为 SHOW_CARD_CONTENT_BLOCK_TOOL_DEFINITION。
    expect(SHOW_CARD_TOOL_DEFINITION).toEqual(schemaDocument);
    expect(schemaDocument.function.strict).toBe(true);
    const cardAnyOf = schemaDocument.function.parameters.properties.card.anyOf;
    // 六型卡片（无 null 分支）
    expect(cardAnyOf).toHaveLength(6);
    expect(cardAnyOf.filter((branch) => branch.type === 'object')).toHaveLength(6);
    expect(schemaDocument.function.parameters.required).toEqual(['card']);
  });

  it('uses all ten supplied examples and the user-confirmed 10-to-6 mapping', () => {
    expect(mappingDocument.variants.map((item) => item.type)).toEqual([
      'text', 'feedback', 'list', 'score', 'weather', 'map',
    ]);
    for (const example of examplesDocument.examples) {
      expect(validateArguments(example), JSON.stringify(validateArguments.errors)).toBe(true);
    }
  });
});

describe('legal mock tool_call fixtures', () => {
  it.each(legalCases)('$id $label', async (testCase) => {
    const cardCount = messages.filter((message) => message.type === 'delegation.card').length;
    const schemaValid = validateArguments(testCase.arguments);
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: testCase.id,
      name: testCase.toolName,
      args_raw: argsRaw(testCase),
    });
    await tick();

    const emitted = messages.filter((message) => message.type === 'delegation.card').slice(cardCount);
    const result = resultFor(testCase.id);
    const expectedType = (testCase.arguments as { card: { type: string } }).card.type;
    const log = ctx.sqlite.db
      .prepare('SELECT name, status FROM tool_call_log WHERE tool_call_id = ? ORDER BY rowid DESC LIMIT 1')
      .get(testCase.id) as { name: string; status: string } | undefined;
    const passed =
      schemaValid &&
      log?.name === 'show_card' &&
      log.status === 'done' &&
      emitted.length === 1 &&
      emitted[0]?.type === 'delegation.card' &&
      emitted[0].card.type === expectedType &&
      result?.result === '{"status":"shown"}';

    rows.push({
      id: testCase.id,
      category: 'legal',
      expectedTool: `show_card/${expectedType}`,
      actualTool: log === undefined ? 'none' : `${log.name}/${emitted[0]?.type === 'delegation.card' ? emitted[0].card.type : 'none'}`,
      schema: schemaValid ? 'PASS' : 'FAIL',
      dispatch: passed ? 'PASS' : 'FAIL',
      render: 'PENDING',
      conclusion: passed ? 'PASS' : 'FAIL',
    });

    expect(schemaValid, JSON.stringify(validateArguments.errors)).toBe(true);
    expect(passed).toBe(true);
  });
});

describe('invalid and legacy mock tool_call fixtures', () => {
  it.each(invalidCases)('$id $category $toolName', async (testCase) => {
    const cardCount = messages.filter((message) => message.type === 'delegation.card').length;
    const schemaValid = testCase.toolName === 'show_card' && testCase.argumentsRaw === undefined
      ? validateArguments(testCase.arguments)
      : null;
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: testCase.id,
      name: testCase.toolName,
      args_raw: argsRaw(testCase),
    });
    await tick();

    const emitted = messages.filter((message) => message.type === 'delegation.card').slice(cardCount);
    const result = resultFor(testCase.id);
    const oldName = testCase.toolName !== 'show_card';
    const rejected = oldName
      ? emitted.length === 0 && result?.result === '{"status":"ok"}'
      : emitted.length === 0 && result?.result === '{"status":"rejected","reason":"invalid_card"}';

    rows.push({
      id: testCase.id,
      category: testCase.category ?? 'invalid',
      expectedTool: oldName ? 'ignored legacy tool' : 'show_card rejected',
      actualTool: oldName ? `ignored:${testCase.toolName}` : 'show_card/rejected',
      schema: schemaValid === null ? 'N/A' : schemaValid ? 'ACCEPTED_BY_SCHEMA' : 'REJECTED',
      dispatch: rejected ? 'PASS' : 'FAIL',
      render: 'NOT_RENDERED',
      conclusion: rejected ? 'PASS' : 'FAIL',
    });

    expect(emitted).toHaveLength(0);
    expect(rejected).toBe(true);
  });
});
