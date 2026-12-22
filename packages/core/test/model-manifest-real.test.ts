/**
 * 模型清单与上游的真实核对（默认跳过；要联网，CPM_MODEL_MANIFEST_REAL=1 才跑）：
 *   CPM_MODEL_MANIFEST_REAL=1 pnpm -F @cpmo/core exec vitest run test/model-manifest-real.test.ts
 *
 * 为什么要有这个用例：转写 / Embedding / 声纹三套模型的 size 与 sha256 是硬校验的唯一事实源，写错一个字节，
 * 下载器在比体积那一步就判「上游文件体积与清单不符」并换源，换完所有源还是一样——该模型**永远下载不成功**，
 * 而报错看起来像网络问题。2026-12-18 内测反馈的声纹模型就是如此（清单 28_281_138，两个源上都是 28_281_139，
 * 哈希也完全不同），纯离线单测看不出来，只有拿真实上游比对才会现形。
 *
 * 核对方式（只取 1 字节，不整文件下载）：
 * - 体积：带 `Range: bytes=0-0` 请求，读响应的 `Content-Range: bytes 0-0/<total>` 里的 total；
 * - 哈希：HF（hf-mirror / huggingface.co）对 LFS 大文件回 `X-Linked-ETag` = 该对象的 sha256，有就比；
 * - 小文件（非 LFS）上游常不支持 Range：体积在 SMALL_FILE_MAX 以内的改为整文件 GET 后本机算 sha256；
 *   再大又不支持 Range 的只能跳过并在输出里标注（不算失败）。
 *
 * 每个源都单独核对：某个源坏了（镜像没同步）与我们清单错了是两回事，报告里要分得清。
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ASR_ALL_MODELS } from '../src/plugins/asr/local-models';
import { EMBEDDING_LOCAL_MODELS } from '../src/plugins/search/local-models';
import { SPEAKER_LOCK_MODEL } from '../src/plugins/speaker-lock/spec';

const REAL = process.env.CPM_MODEL_MANIFEST_REAL === '1';
/** 不支持 Range 时愿意整文件下载核对的上限（小的 tokenizer / tokens.txt 都在这以内）。 */
const SMALL_FILE_MAX = 4 * 1024 * 1024;
const TIMEOUT = 10 * 60_000;

interface ManifestEntry {
  /** 报告里的名字，如 `speakerLock/model.onnx`。 */
  label: string;
  size: number;
  sha256: string;
  sources: readonly string[];
}

/** 全部要核对的清单项（新增模型时自动纳入，不用改这个用例）。 */
function allEntries(): ManifestEntry[] {
  const entries: ManifestEntry[] = [];
  for (const [id, spec] of Object.entries(ASR_ALL_MODELS)) {
    for (const file of [spec.model, spec.tokens]) {
      entries.push({ label: `asr/${id}/${file.rel}`, size: file.size, sha256: file.sha256, sources: file.sources });
    }
  }
  for (const [id, spec] of Object.entries(EMBEDDING_LOCAL_MODELS)) {
    for (const file of spec.files) {
      entries.push({ label: `embedding/${id}/${file.rel}`, size: file.size, sha256: file.sha256, sources: file.sources });
    }
  }
  entries.push({
    label: `speakerLock/${SPEAKER_LOCK_MODEL.rel}`,
    size: SPEAKER_LOCK_MODEL.size,
    sha256: SPEAKER_LOCK_MODEL.sha256,
    sources: SPEAKER_LOCK_MODEL.sources,
  });
  return entries;
}

/** `bytes 0-0/<total>` 里的 total。 */
function rangeTotal(header: string | null): number | undefined {
  const match = /\/(\d+)\s*$/.exec(header?.trim() ?? '');
  return match === null ? undefined : Number(match[1]);
}

/** 带引号的 64 位 hex → sha256。 */
function hex64(raw: string | null): string | undefined {
  const value = raw?.replace(/"/g, '').trim();
  return value !== undefined && /^[0-9a-f]{64}$/.test(value) ? value : undefined;
}

/**
 * 取一个源的「体积 + 哈希」线索。
 * HF（hf-mirror / huggingface.co）把 LFS 对象的 sha256 与体积放在 **302 本身** 的 `X-Linked-ETag` /
 * `X-Linked-Size` 上，而 fetch 跟完跳转后只给最终响应——所以先 `redirect: 'manual'` 把 302 的头读下来，
 * 再手动跟一次拿 `Content-Range`。
 */
async function probeSource(url: string): Promise<{ total?: number; sha?: string; status: number }> {
  const first = await fetch(url, { headers: { Range: 'bytes=0-0' }, redirect: 'manual', signal: AbortSignal.timeout(60_000) });
  const sha = hex64(first.headers.get('x-linked-etag'));
  const linkedSize = Number(first.headers.get('x-linked-size') ?? NaN);
  let total = rangeTotal(first.headers.get('content-range')) ?? (Number.isFinite(linkedSize) ? linkedSize : undefined);
  const location = first.headers.get('location');
  await first.body?.cancel();
  if (first.status >= 300 && first.status < 400 && location !== null) {
    const next = await fetch(new URL(location, url), { headers: { Range: 'bytes=0-0' }, redirect: 'follow', signal: AbortSignal.timeout(60_000) });
    total ??= rangeTotal(next.headers.get('content-range'));
    const status = next.status;
    await next.body?.cancel();
    return { ...(total !== undefined ? { total } : {}), ...(sha !== undefined ? { sha } : {}), status };
  }
  return { ...(total !== undefined ? { total } : {}), ...(sha !== undefined ? { sha } : {}), status: first.status };
}

/** 核对一个源，返回「哪里对不上」的说明；全对（或只能跳过）返回 undefined。 */
async function checkSource(entry: ManifestEntry, url: string): Promise<string | undefined> {
  const host = new URL(url).host;
  let probe: { total?: number; sha?: string; status: number };
  try {
    probe = await probeSource(url);
  } catch (error) {
    return `${entry.label} @ ${host}：请求失败（${String((error as Error)?.message ?? error)}）`;
  }
  if (probe.status >= 400) return `${entry.label} @ ${host}：HTTP ${probe.status}`;
  const { total, sha } = probe;

  if (total !== undefined && total !== entry.size) {
    return `${entry.label} @ ${host}：体积不符——清单 ${entry.size}，源上 ${total}${sha !== undefined ? `（源上 sha256 ${sha}）` : ''}`;
  }
  if (sha !== undefined && sha !== entry.sha256) {
    return `${entry.label} @ ${host}：SHA256 不符——清单 ${entry.sha256}，源上 ${sha}`;
  }
  if (total !== undefined && sha !== undefined) return undefined; // 体积 + 哈希都已核对

  // 没拿全：小文件整个下来本机算哈希；大文件只能报「这一项没核全」，不算失败
  if (entry.size > SMALL_FILE_MAX) {
    console.warn(`未核全（源不给 ${total === undefined ? 'Content-Range' : 'X-Linked-ETag'}，文件过大不整下）：${entry.label} @ ${host}`);
    return undefined;
  }
  const full = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(120_000) });
  if (!full.ok) return `${entry.label} @ ${host}：整文件 GET HTTP ${full.status}`;
  const body = Buffer.from(await full.arrayBuffer());
  if (body.byteLength !== entry.size) return `${entry.label} @ ${host}：体积不符——清单 ${entry.size}，源上 ${body.byteLength}`;
  const actual = createHash('sha256').update(body).digest('hex');
  return actual === entry.sha256 ? undefined : `${entry.label} @ ${host}：SHA256 不符——清单 ${entry.sha256}，实测 ${actual}`;
}

describe.skipIf(!REAL)('模型清单与上游真实核对', () => {
  it(
    '每个模型文件在每个下载源上的体积 / SHA256 都与清单一致',
    async () => {
      const entries = allEntries();
      expect(entries.length).toBeGreaterThan(0);
      const checks = entries.flatMap((entry) => entry.sources.map((url) => checkSource(entry, url)));
      const problems = (await Promise.all(checks)).filter((problem): problem is string => problem !== undefined);
      // 一条都不该有：有就是清单过期（所有源都报）或某个源的镜像坏了（只有那个源报），报告里分得清
      expect(problems, `\n${problems.join('\n')}\n`).toEqual([]);
    },
    TIMEOUT,
  );
});
