/**
 * KWS 宿主 ⇄ worker 的停止握手（kws-engine.ts 与 kws-worker.ts 共用；零依赖——worker 线程也加载它）。
 *
 * 为什么不能直接 worker.terminate()：sherpa-onnx-node 的 native 调用（构造 KeywordSpotter 约 1s、
 * createStream、acceptWaveform……）在返回前还要走 napi（napi_create_external / 读配置对象属性）。
 * env 一旦被标记终止这些 napi 调用就失败，node-addon-api（C++ 异常模式）在回调里二次抛出 →
 * std::terminate → 整个进程 SIGABRT（exit 134）。Node 进程退出时对存活 worker 走的是同一条终止路径，
 * 所以「没 stop 就 process.exit」也一样会炸。
 *
 * 握手：worker 创建时带一块共享内存（Int32Array，两个槽），全部读写走 Atomics（顺序一致）：
 * - STOP：宿主置 1 = 请求停止（只置不清）；
 * - BUSY：worker 进 native 段前置 1、出来置 0 并 notify；宿主创建 worker 时预置 1
 *   （脚本加载 + 模型构造整段都算 native 段）。
 * worker 进 native 段前「先置 BUSY 再读 STOP」，读到 1 就不进、在安全点自行退出；
 * 宿主「先置 STOP 再读 BUSY」，读到 0 即可断定 worker 此刻不在、之后也不会再进 native 段
 * （Dekker 式互斥：两边不可能同时放行）。worker 空闲时靠 {type:'stop'} 消息唤醒。
 */

/** 控制块槽位：宿主请求停止。 */
export const KWS_CONTROL_STOP = 0;
/** 控制块槽位：worker 正处于 native 段。 */
export const KWS_CONTROL_BUSY = 1;
/** 控制块槽位数。 */
export const KWS_CONTROL_SLOTS = 2;
