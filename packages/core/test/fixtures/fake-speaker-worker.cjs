/**
 * 假声纹 worker（测试用，不加载 sherpa、不碰真实模型）：忠实实现 speaker worker-protocol 的 STOP/BUSY 握手，
 * embedding 由输入 PCM 的首个 int16 样本符号决定「说话人」——正号 → 轴 0（主人），负号 → 轴 1（他人），
 * 产出 192 维单位向量（维度与 SPEAKER_LOCK_MODEL.dim 一致，账号声纹才被判为可用）。
 * cosine(主人,主人)=1、cosine(他人,主人)=0，用来驱动 pass / reject 判定。
 */
const { parentPort, workerData } = require('node:worker_threads');

const SPEAKER_CONTROL_STOP = 0;
const SPEAKER_CONTROL_BUSY = 1;
const DIM = 192;

const control = workerData.control;
const leaveNative = () => {
  Atomics.store(control, SPEAKER_CONTROL_BUSY, 0);
  Atomics.notify(control, SPEAKER_CONTROL_BUSY);
};

// 宿主预置 BUSY=1：初始化（此处无 native 工作）后清掉并报 ready。
leaveNative();
parentPort.postMessage({ type: 'ready', loadMs: 1, dim: DIM });

parentPort.on('message', (message) => {
  if (message.type === 'stop') {
    leaveNative();
    process.exit(0);
    return;
  }
  if (message.type !== 'embed') return;
  const raw = Buffer.from(message.pcm16b64, 'base64');
  const first = raw.length >= 2 ? raw.readInt16LE(0) : 0;
  const axis = first >= 0 ? 0 : 1;
  const embedding = new Array(DIM).fill(0);
  embedding[axis] = 1;
  parentPort.postMessage({ type: 'result', id: message.id, embedding, computeMs: 1 });
});
