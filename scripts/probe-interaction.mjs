#!/usr/bin/env node
// 交互端协议探针（沿用更早那版桌宠的直连探针思路）：
// 纯 node 直连 admin-server /ws/interaction，复刻浏览器交互端的 wire 行为，
// 不起浏览器即可验证 session bridge 的协议契约与音频时钟。
//
// 流程：session.start(连接后即静音) → N 秒静音帧（静音≠停止发送，时钟红线）
//       → unmute + 一句话（默认 3 秒全零语音帧；要让真实语音模型开口请用 PROBE_SPEECH_WAV
//         给一段真实语音）→ 等口播 → control:interrupt → 收尾统计。
// 只有真实链路：语音模型未配置 / 连不上时服务端回 session.state{error, errorKind}，探针如实报错。
//
// 输出：事件类型计数表、lane 序列、首响 ms（说完→首个口播事件）、总字节。
// 退出码：0 协议通 / 1 协议错（形状或时序不符）/ 2 连不上。
//
// 用法：
//   pnpm probe:interaction [-- ws://127.0.0.1:46300/ws/interaction [静音秒数N=5] ["一句话文本"]]
//   node scripts/probe-interaction.mjs ws://127.0.0.1:46300/ws/interaction 5 "你好探针"
//
// 模式：
//   PROBE_MODE=expect-error          精简流程：session.start → 等带 error 的 session.state
//                                    （语音模型未配置 / 连不上时的如实报错验证），收到即退出码 0；
//                                    PROBE_EXPECT_ERROR_KIND=unconfigured|unreachable|… 可断言类别
//                                    （旧名 expect-core-error 仍可用）
//   PROBE_MODE=transport             传输面验证：只断言会话建立 + unit.tick 持续到达 + 无错误状态
//   PROBE_SPEECH_WAV2=/path2.wav     第二句语音（首句委派跑着时说第二句 → 期望第二个 delegate_task
//                                    成为管道；配 PROBE_GAP_S 两句间隔、PROBE_POST_SPEAK_HOLD_S
//                                    垫场口播后保活秒数等后台回填）
//   PROBE_SPEECH_WAV=/path.wav       用真实语音（16kHz mono s16le WAV）代替全零帧作为"一句话"

import fs from 'node:fs';
import { createRequire } from 'node:module';

// 复用仓库既有 ws 依赖（root 无 ws，借 @cpmo/core 的解析路径）
const require = createRequire(new URL('../packages/core/package.json', import.meta.url));
const WebSocket = require('ws');

const url = process.argv[2] || 'ws://127.0.0.1:46300/ws/interaction';
const silenceSeconds = Number(process.argv[3] || 5);
const utterance = process.argv[4] || '你好，这是探针的一句话。';
/** full | expect-error | transport（expect-core-error 为旧名）。 */
const probeMode = process.env.PROBE_MODE === 'expect-core-error' ? 'expect-error' : process.env.PROBE_MODE || 'full';
/** expect-error 模式下期望的 errorKind（空=不断言类别）。 */
const expectErrorKind = process.env.PROBE_EXPECT_ERROR_KIND || '';
/** transport 模式：发满多少拍后收尾判定。 */
const TRANSPORT_SECONDS = 8;

/** 可选真实语音（16k mono s16le WAV → 每秒一片 base64）。 */
function loadWavSlicesB64(file) {
  const buf = fs.readFileSync(file);
  if (buf.toString('ascii', 0, 4) !== 'RIFF') throw new Error('not RIFF');
  let offset = 12;
  let dataStart = -1;
  let dataLen = 0;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'data') {
      dataStart = offset + 8;
      dataLen = size;
    }
    offset += 8 + size + (size % 2);
  }
  if (dataStart < 0) throw new Error('WAV data chunk not found');
  const bytesPerSecond = 16_000 * 2;
  const data = buf.subarray(dataStart, dataStart + dataLen);
  const slices = [];
  for (let cursor = 0; cursor < data.length; cursor += bytesPerSecond) {
    const slice = Buffer.alloc(bytesPerSecond);
    data.copy(slice, 0, cursor, Math.min(cursor + bytesPerSecond, data.length));
    slices.push(slice.toString('base64'));
  }
  return slices;
}
const speechSlices = process.env.PROBE_SPEECH_WAV ? loadWavSlicesB64(process.env.PROBE_SPEECH_WAV) : null;
/** 可选第二句真实语音（pipeMode 真机验证：首句委派还在跑时说第二句 → 期望第二个 delegate_task 成为管道）。 */
const speechSlices2 = process.env.PROBE_SPEECH_WAV2 ? loadWavSlicesB64(process.env.PROBE_SPEECH_WAV2) : null;
/** 两句之间的静音间隔秒数（给模型发出首个 delegate_task 的时间）。 */
const GAP_S = Number(process.env.PROBE_GAP_S || 6);
/** 默认"一句话"的时长（秒）。 */
const UTTER_SECONDS = 3;
/** 说完后等口播的超时；到点没口播判协议错。 */
/** 说完后等口播的超时（core 委派闭环 ASR+委派+ReAct+回填 需更久，可 PROBE_SPEAK_WAIT_MS 调大）。 */
const SPEAK_WAIT_MS = Number(process.env.PROBE_SPEAK_WAIT_MS || 15_000);
/** 打断后等确认（session.state.interrupted / unit.tick.interrupted）的超时。 */
const INTERRUPT_WAIT_MS = 5_000;

/** 1 秒 16kHz mono PCM16 静音帧（32000 字节全零）。 */
const PCM16_SECOND_B64 = Buffer.alloc(16_000 * 2).toString('base64');

const KNOWN_SERVER_TYPES = new Set(['unit.tick', 'audio.out', 'transcript.delta', 'delegation.update', 'delegation.message', 'session.state']);

const t0 = Date.now();
const log = (msg) => console.log(`[${String(Date.now() - t0).padStart(6)}ms] ${msg}`);

// ── 统计 ──
const eventCounts = new Map(); // type → count
const laneSeq = []; // unit.tick lane 序列
const issues = []; // 协议问题清单（非空即退出码 1）
let totalBytesDown = 0;
let totalBytesUp = 0;
let transcriptText = '';
let sessionStateSeen = false;
let firstResponseMs; // 说完 → 首个口播事件
let utterEndAt; // 最后一个"语音"帧发出时刻
let interruptSentAt;
let holdArmed = false;
let interruptAcked = false;
let finished = false;

let seq = 0;
let phase = 'mutedSilence'; // mutedSilence → uttering → waitSpeak → waitInterrupt → done
let phaseTicks = 0;

const ws = new WebSocket(url, { handshakeTimeout: 5_000 });

const send = (obj) => {
  const frame = JSON.stringify(obj);
  totalBytesUp += Buffer.byteLength(frame);
  ws.send(frame);
};

const finish = (code, reason) => {
  if (finished) return;
  finished = true;
  log(`==== 收尾（${reason}）====`);
  console.log('事件类型计数：', Object.fromEntries([...eventCounts.entries()].sort()));
  console.log(`lane 序列（${laneSeq.length} 拍）：${laneSeq.join(' ')}`);
  console.log(`首响：${firstResponseMs !== undefined ? `${firstResponseMs}ms（说完→首个口播事件）` : '（未观测到口播）'}`);
  console.log(`口播转写：${transcriptText || '（无）'}`);
  console.log(`总字节：上行 ${totalBytesUp} / 下行 ${totalBytesDown}`);
  console.log(`打断确认：${interruptAcked ? '是' : '否'}`);
  if (issues.length > 0) console.log('协议问题：\n  - ' + issues.join('\n  - '));
  try {
    ws.close();
  } catch {}
  setTimeout(() => process.exit(code), 300);
};

let connected = false;

ws.on('open', () => {
  connected = true;
  log(`WS 已连接 ${url}`);
  send({ type: 'session.start', options: { muteOnConnect: true } });
  log(`已发 session.start（连接后即静音）；先发 ${silenceSeconds} 秒静音帧`);
  const utterSeconds = speechSlices ? Math.min(speechSlices.length, 12) : UTTER_SECONDS;
  // 每秒一帧的上行时钟（静音期间照发——音频时钟红线）
  const timer = setInterval(() => {
    if (finished) return clearInterval(timer);
    const pcm16 =
      phase === 'uttering' && speechSlices
        ? speechSlices[Math.min(phaseTicks, speechSlices.length - 1)]
        : phase === 'uttering2' && speechSlices2
          ? speechSlices2[Math.min(phaseTicks, speechSlices2.length - 1)]
          : PCM16_SECOND_B64;
    send({ type: 'audio.chunk', pcm16, seq: seq++ });
    phaseTicks += 1;
    if (probeMode === 'transport') {
      // 传输面验证：静音帧发满即收尾（mute 照拍 = 音频时钟红线的链路级验证）
      if (seq >= TRANSPORT_SECONDS) {
        if (laneSeq.length < TRANSPORT_SECONDS - 2) {
          issues.push(`unit.tick 不足：${laneSeq.length}/${TRANSPORT_SECONDS}（时钟掉拍或链路未接通）`);
        }
        if (!sessionStateSeen) issues.push('未收到 session.state');
        finish(issues.length > 0 ? 1 : 0, 'transport 验证收尾');
      }
      return;
    }
    if (phase === 'mutedSilence' && phaseTicks >= silenceSeconds) {
      send({ type: 'control', action: 'unmute' });
      log(
        `静音帧发满 ${silenceSeconds} 秒，unmute 并"说"一句话：「${utterance}」` +
          `（${speechSlices ? `真实语音 ${utterSeconds} 秒` : `以 ${UTTER_SECONDS} 秒语音帧模拟`}）`,
      );
      phase = 'uttering';
      phaseTicks = 0;
    } else if (phase === 'uttering' && phaseTicks >= utterSeconds && speechSlices2) {
      // 双句模式：首句说完 → 静音 GAP_S 秒 → 第二句 → 再等口播
      phase = 'gap';
      phaseTicks = 0;
      log(`首句说完，静音 ${GAP_S}s 后说第二句（pipeMode 验证）`);
    } else if (phase === 'gap' && phaseTicks >= GAP_S) {
      phase = 'uttering2';
      phaseTicks = 0;
      log(`开始第二句（真实语音 ${Math.min(speechSlices2.length, 12)} 秒）`);
    } else if (phase === 'uttering2' && phaseTicks >= Math.min(speechSlices2.length, 12)) {
      utterEndAt = Date.now();
      phase = 'waitSpeak';
      log('第二句说完，等模型口播…');
      setTimeout(() => {
        if (phase === 'waitSpeak' && !finished) {
          issues.push(`说完后 ${SPEAK_WAIT_MS}ms 内未观测到口播（transcript.delta / lane=speak）`);
          finish(1, '等口播超时');
        }
      }, SPEAK_WAIT_MS);
    } else if (phase === 'uttering' && phaseTicks >= utterSeconds) {
      utterEndAt = Date.now();
      phase = 'waitSpeak';
      log('一句话说完，等模型口播…');
      setTimeout(() => {
        if (phase === 'waitSpeak' && !finished) {
          issues.push(`说完后 ${SPEAK_WAIT_MS}ms 内未观测到口播（transcript.delta / lane=speak）`);
          finish(1, '等口播超时');
        }
      }, SPEAK_WAIT_MS);
    }
  }, 1_000);
  ws.on('close', () => clearInterval(timer));
});

ws.on('message', (data) => {
  const raw = String(data);
  totalBytesDown += Buffer.byteLength(raw);
  let evt;
  try {
    evt = JSON.parse(raw);
  } catch {
    issues.push(`非 JSON 下行帧：${raw.slice(0, 80)}`);
    return;
  }
  const type = String(evt.type || '?');
  eventCounts.set(type, (eventCounts.get(type) || 0) + 1);
  if (!KNOWN_SERVER_TYPES.has(type)) {
    issues.push(`未知下行事件类型：${type}`);
    return;
  }
  switch (type) {
    case 'session.state':
      sessionStateSeen = true;
      if (probeMode === 'expect-error') {
        if (typeof evt.error === 'string' && evt.error !== '') {
          log(`收到如实报错（errorKind=${evt.errorKind ?? '?'}）：${evt.error}`);
          if (expectErrorKind && evt.errorKind !== expectErrorKind) {
            issues.push(`错误类别不符：期望 errorKind=${expectErrorKind}，实收 ${evt.errorKind ?? '（无）'}`);
            return finish(1, '错误类别不符');
          }
          return finish(0, '如实报错验证通过');
        }
        break;
      }
      if (evt.error !== undefined) {
        issues.push(`session.state 带错误：${evt.error}`);
        return finish(1, '链路错误');
      }
      if (evt.interrupted === true) {
        interruptAcked = true;
        log(`session.state：active=${evt.active} muted=${evt.muted} interrupted=true`);
      } else if ((eventCounts.get('session.state') || 0) <= 2) {
        log(`session.state：active=${evt.active} muted=${evt.muted}`);
      }
      break;
    case 'unit.tick':
      laneSeq.push(evt.lane + (evt.interrupted ? '!' : ''));
      if (evt.interrupted === true) interruptAcked = true;
      if (evt.lane === 'speak') markFirstResponse('unit.tick lane=speak');
      break;
    case 'transcript.delta':
      transcriptText += String(evt.text ?? '');
      markFirstResponse('transcript.delta');
      break;
    case 'audio.out':
      markFirstResponse('audio.out');
      break;
    case 'delegation.update':
      log(`delegation.update：${evt.delegationId} ${evt.status}「${evt.summary}」`);
      break;
  }
  // 口播观测到后 2 拍发打断
  if (phase === 'waitSpeak' && firstResponseMs !== undefined) {
    if (speechSlices2 && !holdArmed) {
      // 双句/委派验证：首个口播是垫场，真正要等的是后台回填后的结论口播——按 PROBE_POST_SPEAK_HOLD_S 继续保活
      holdArmed = true;
      const holdS = Number(process.env.PROBE_POST_SPEAK_HOLD_S || 30);
      log(`垫场口播已到，保活 ${holdS}s 等后台回填与结论口播…`);
      setTimeout(() => { if (!finished) finish(issues.length > 0 ? 1 : 0, '双句委派验证收尾'); }, holdS * 1000);
      return;
    }
    if (speechSlices2) return;
    phase = 'waitInterrupt';
    setTimeout(() => {
      if (finished) return;
      interruptSentAt = Date.now();
      send({ type: 'control', action: 'interrupt' });
      log('已发 control:interrupt');
      setTimeout(() => {
        if (finished) return;
        if (!interruptAcked) {
          issues.push(`interrupt 后 ${INTERRUPT_WAIT_MS}ms 未见 session.state.interrupted / unit.tick.interrupted`);
          return finish(1, '打断未确认');
        }
        if (!sessionStateSeen) issues.push('全程未收到 session.state');
        finish(issues.length > 0 ? 1 : 0, issues.length > 0 ? '有协议问题' : '全流程通过');
      }, INTERRUPT_WAIT_MS);
    }, 2_000);
  }
});

function markFirstResponse(via) {
  if (firstResponseMs !== undefined || utterEndAt === undefined) return;
  firstResponseMs = Date.now() - utterEndAt;
  log(`首个口播事件（${via}），首响 ${firstResponseMs}ms`);
}

ws.on('error', (error) => {
  if (!connected) {
    console.error(`连不上 ${url}：${error.message}`);
    console.error('先启动 admin-server：pnpm -r build && node packages/admin-server/dist/index.js');
    process.exit(2);
  }
  issues.push(`WS 错误：${error.message}`);
  finish(1, 'ws error');
});
ws.on('close', (code) => {
  if (!finished) {
    log(`WS 意外关闭 code=${code}`);
    issues.push(`WS 提前关闭（code=${code}）`);
    finish(1, 'ws close');
  }
});
// 兜底总超时
setTimeout(() => {
  issues.push('总超时');
  finish(1, '总超时');
}, Math.max(60_000, SPEAK_WAIT_MS + 45_000));
// expect-error 模式：错误状态应在 session.start 后即刻到达（连不上时含一次握手超时）
if (probeMode === 'expect-error') {
  setTimeout(() => {
    if (finished) return;
    issues.push('10s 内未收到带 error 的 session.state');
    finish(1, 'expect-error 超时');
  }, 10_000);
}
