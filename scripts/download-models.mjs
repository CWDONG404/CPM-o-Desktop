#!/usr/bin/env node
/**
 * 感知模型下载脚本（architecture.md §4 G2 选型，2026-08-31）。
 *
 * 四个模型单元 → data/models/（与 @cpmo/core plugins/perception 的目录布局严格一致）：
 *   silero  silero_vad.onnx                     （v4！sherpa-onnx 1.12 不支持 v5）
 *   kws     kws/{encoder,decoder,joiner}-….int8.onnx + tokens.txt（wenetspeech-3.3M）
 *   face    face/det_500m.onnx（SCRFD-500M）+ face/w600k_mbf.onnx（ArcFace-mbf，
 *           insightface buffalo_sc 包解出；权重非商用许可）
 *
 * 机制：双源（ModelScope / HuggingFace / GitHub+镜像）自动切换；.part 断点续传 +
 * 原子 rename；SHA256/体积校验；进度打印。网络不可用时打印手动下载指引后退出码 1
 * ——模型缺失只会让对应感知能力降级（precheck warn），不影响 CPM-o Desktop 其他部分。
 *
 * 用法：node scripts/download-models.mjs [--dir data/models] [silero|kws|face ...]
 */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileP = promisify(execFile);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const MS = (repo, file) => `https://modelscope.cn/models/${repo}/resolve/master/${file}`;
const HF = (repo, file) => `https://huggingface.co/${repo}/resolve/main/${file}`;
const KWS_REPO = 'pkufool/sherpa-onnx-kws-zipformer-wenetspeech-3.3M-2024-01-01';
const INSIGHTFACE_ZIP = 'https://github.com/deepinsight/insightface/releases/download/v0.7/buffalo_sc.zip';
/** gh 反代镜像（社区服务，内容有 SHA256 兜底；失败自动回退直连）。 */
const GH_MIRROR = `https://ghfast.top/${INSIGHTFACE_ZIP}`;

/** 体积与 SHA256：silero/kws 沿用 2026-08 的实测清单；face 为本仓实测。 */
const UNITS = [
  {
    id: 'silero',
    label: 'silero-VAD v4（~2MB，KWS 门控）',
    files: [
      {
        rel: 'silero_vad.onnx',
        size: 1807522,
        sha256: 'a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28',
        sources: [MS('pengzhendong/silero-vad', 'v4/silero_vad.onnx'), HF('csukuangfj/vad', 'silero_vad.onnx')],
      },
    ],
  },
  {
    id: 'kws',
    label: 'KWS 唤醒词 wenetspeech-3.3M（~5MB）',
    files: [
      {
        rel: 'kws/encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx',
        size: 4807159,
        sha256: '017af32f2c0138f931d05fbc009ee864295e910aff304f77d2f563815fc834fb',
        sources: [MS(KWS_REPO, 'encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx')],
      },
      {
        rel: 'kws/decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx',
        size: 181025,
        sha256: 'fe53b8d6a07bc5373d1770649025a5a985c8fb3dab70323386a1b73aacba0546',
        sources: [MS(KWS_REPO, 'decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx')],
      },
      {
        rel: 'kws/joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx',
        size: 65208,
        sha256: '431de10b554f134ef8af320feea2db337e641290449a3d3f6cb6e5f5fd2c9c3d',
        sources: [MS(KWS_REPO, 'joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx')],
      },
      {
        rel: 'kws/tokens.txt',
        size: 1627,
        sha256: '72316508d9119696145abc6f1f8cdc46287535c34e5ce7e595f845cb1499cf2e',
        sources: [MS(KWS_REPO, 'tokens.txt')],
      },
    ],
  },
  {
    id: 'face',
    label: 'SCRFD-500M + ArcFace-mbf（buffalo_sc.zip ~15MB，insightface 非商用）',
    files: [
      {
        rel: 'face/buffalo_sc.zip',
        size: 14969382,
        // GitHub release 资产不可变；哈希 2026-08-31 实测。
        // 本地网络实测 github 直连吞吐近零、镜像 2MB/s+，故镜像优先（SHA256 强校验兜底）。
        sha256: '57d31b56b6ffa911c8a73cfc1707c73cab76efe7f13b675a05223bf42de47c72',
        sources: [GH_MIRROR, INSIGHTFACE_ZIP],
      },
    ],
    /** 解压出 det_500m.onnx / w600k_mbf.onnx 后删归档（zip 内无顶层目录）。 */
    async postInstall(modelDir) {
      const faceDir = join(modelDir, 'face');
      const zip = join(faceDir, 'buffalo_sc.zip');
      // tar 全平台可用（macOS/Linux 自带；Win10 1803+ 内置 bsdtar，支持 zip）
      await execFileP('tar', ['-xf', zip, '-C', faceDir], { timeout: 120_000 });
      for (const name of ['det_500m.onnx', 'w600k_mbf.onnx']) {
        if (!existsSync(join(faceDir, name))) throw new Error(`解压后未找到 ${name}（归档结构变化？）`);
      }
      unlinkSync(zip);
    },
    /** 就绪判定看解压产物（归档装完即删）。 */
    installed(modelDir) {
      return ['det_500m.onnx', 'w600k_mbf.onnx'].every((name) => existsSync(join(modelDir, 'face', name)));
    },
  },
];

// ─── CLI 参数 ────────────────────────────────────────────────

const args = process.argv.slice(2);
let modelDir = join(repoRoot, 'data', 'models');
const wantedIds = [];
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--dir') {
    modelDir = resolve(args[++i] ?? modelDir);
  } else {
    wantedIds.push(args[i]);
  }
}

// ─── 下载与校验 ─────────────────────────────────────────────

function sha256File(path) {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash('sha256');
    createReadStream(path)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolvePromise(hash.digest('hex')))
      .on('error', reject);
  });
}

function fileInstalled(file) {
  const target = join(modelDir, file.rel);
  return existsSync(target) && statSync(target).size === file.size;
}

function unitInstalled(unit) {
  if (unit.installed) return unit.installed(modelDir);
  return unit.files.every(fileInstalled);
}

/** 单文件下载：.part 断点续传 → 体积/SHA256 校验 → 原子 rename。 */
async function downloadFile(file, url) {
  const target = join(modelDir, file.rel);
  mkdirSync(dirname(target), { recursive: true });
  const part = `${target}.part`;
  let offset = 0;
  if (existsSync(part)) {
    const size = statSync(part).size;
    if (size < file.size) offset = size;
    else unlinkSync(part);
  }
  const headers = offset > 0 ? { Range: `bytes=${offset}-` } : {};
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(600_000) });
  if (response.status === 200 && offset > 0) {
    offset = 0;
    unlinkSync(part);
  } else if (response.status !== 200 && response.status !== 206) {
    throw new Error(`HTTP ${response.status}`);
  }
  if (!response.body) throw new Error('响应无 body');
  const stream = createWriteStream(part, { flags: offset > 0 ? 'a' : 'w' });
  const reader = response.body.getReader();
  let written = offset;
  let lastPrint = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value?.byteLength > 0) {
        await new Promise((resolveWrite, reject) => {
          stream.write(Buffer.from(value), (error) => (error ? reject(error) : resolveWrite()));
        });
        written += value.byteLength;
        const now = Date.now();
        if (now - lastPrint > 500) {
          lastPrint = now;
          const pct = ((written / file.size) * 100).toFixed(1);
          process.stdout.write(`\r  ${file.rel}  ${(written / 1e6).toFixed(1)}/${(file.size / 1e6).toFixed(1)}MB (${pct}%)   `);
        }
      }
    }
  } finally {
    await new Promise((resolveEnd) => stream.end(resolveEnd));
    reader.releaseLock?.();
  }
  process.stdout.write('\n');
  const got = statSync(part).size;
  if (got !== file.size) throw new Error(`体积不符：预期 ${file.size}，实得 ${got}`);
  if (file.sha256) {
    const hash = await sha256File(part);
    if (hash !== file.sha256) {
      unlinkSync(part);
      throw new Error('SHA256 校验失败（已删除，可重试）');
    }
  }
  renameSync(part, target);
  console.log(`  ✔ ${file.rel}（SHA256 校验通过）`);
}

async function downloadUnit(unit) {
  for (const file of unit.files) {
    if (fileInstalled(file)) {
      console.log(`  ✔ ${file.rel}（已就绪，跳过）`);
      continue;
    }
    const errors = [];
    let ok = false;
    for (const url of file.sources) {
      console.log(`  ⇣ ${file.rel} ← ${new URL(url).host}`);
      try {
        await downloadFile(file, url);
        ok = true;
        break;
      } catch (error) {
        errors.push(`${new URL(url).host}: ${error.message}`);
        console.log(`  ✘ 失败（${error.message}），切换备源…`);
      }
    }
    if (!ok) throw new Error(`${file.rel} 全部源失败——${errors.join('；')}`);
  }
  if (unit.postInstall) {
    console.log('  ⚙ 解压/安装…');
    await unit.postInstall(modelDir);
  }
}

function printManualGuide() {
  console.log(`
─── 手动下载指引（网络不可用时） ───────────────────────────────
目标目录：${modelDir}

1. silero_vad.onnx（必须 v4，1807522 字节）：
   ${MS('pengzhendong/silero-vad', 'v4/silero_vad.onnx')}
   → ${modelDir}/silero_vad.onnx

2. KWS（sherpa-onnx-kws-zipformer-wenetspeech-3.3M-2024-01-01）：
   https://modelscope.cn/models/${KWS_REPO}/files
   下载 encoder/decoder/joiner 的 *epoch-12-avg-2-chunk-16-left-64.int8.onnx 与 tokens.txt
   → ${modelDir}/kws/

3. 人脸（insightface buffalo_sc，非商用许可）：
   ${INSIGHTFACE_ZIP}
   解压出 det_500m.onnx 与 w600k_mbf.onnx
   → ${modelDir}/face/

放置完成后重启 CPM-o Desktop（或在配置中心触发 perception 配置保存）即自动启用。
────────────────────────────────────────────────────────────────`);
}

async function main() {
  console.log(`感知模型下载 → ${modelDir}\n`);
  const wanted = UNITS.filter((unit) => (wantedIds.length === 0 ? true : wantedIds.includes(unit.id)));
  let failed = 0;
  for (const unit of wanted) {
    console.log(`■ ${unit.id}：${unit.label}`);
    if (unitInstalled(unit)) {
      console.log('  ✔ 已就绪，跳过\n');
      continue;
    }
    try {
      await downloadUnit(unit);
      console.log('  ✔ 完成\n');
    } catch (error) {
      failed += 1;
      console.error(`  ✘ ${unit.id} 失败：${error.message}\n`);
    }
  }
  if (failed > 0) {
    printManualGuide();
    process.exitCode = 1;
  } else {
    console.log('全部模型就绪。');
  }
}

main().catch((error) => {
  console.error(`下载脚本异常：${error.message}`);
  printManualGuide();
  process.exitCode = 1;
});
