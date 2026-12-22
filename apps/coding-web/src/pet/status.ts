 * - store status=connecting，或 session.backendPhase ∈ {queued, preparing} → connecting（排队 / 模型准备中细分文案；
 *   同时以结构化的 connecting（ConnectingDetail）透出排队位置 / 队列长度 / 预计等待，供 coding 前台状态行按词表渲染）；
/**
 * 连接中的细分（结构化，供调用方按界面语言渲染）：
 * - queued：网关排队中，带上网关给了的排队进度（位置 / 队列长度 / 预计等待秒数；没给的项不出现，不补 0）；
 * - preparing：已分配 worker、等语音模型建好会话（init 处理中）；
 * - switching：上下文长度已满，正在换一代连接（输入暂停）。
 */
export type ConnectingDetail =
  | { phase: 'queued'; queuePosition?: number; queueLength?: number; queueEstimatedWaitSeconds?: number }
  | { phase: 'preparing' }
  | { phase: 'switching' };

    /** 排队时网关给的队列总长度（含本会话；没给 = 不显示「共 N 人」）。 */
    queueLength?: number;
    /** 排队时网关估的还要等多久（秒；0 = 网关估不出，不显示预计）。 */
    queueEstimatedWaitSeconds?: number;
  /**
   * status=connecting 的细分（排队 / 模型准备中 / 上下文处理中）：结构化透出，不只有一句粗粒度文案——
   * 桌宠状态条用 label 的短词，coding 前台状态行等要完整信息的地方按词表自己渲染（shell.voiceLink）。
   * 缺省 = 连接中但没有更细的子段（等 WS、等第一帧 session.state）。
   */
  connecting?: ConnectingDetail;
/** 连接中的细分：backendPhase + 网关给了的排队进度（没给的项不出现，不补 0）；没有子段 → undefined。 */
function connectingDetail(session: PetStatusInput['session']): ConnectingDetail | undefined {
  if (session === null) return undefined;
  if (session.backendPhase === 'queued') {
    return {
      phase: 'queued',
      ...(session.queuePosition !== undefined ? { queuePosition: session.queuePosition } : {}),
      ...(session.queueLength !== undefined ? { queueLength: session.queueLength } : {}),
      ...(session.queueEstimatedWaitSeconds !== undefined ? { queueEstimatedWaitSeconds: session.queueEstimatedWaitSeconds } : {}),
    };
  }
  if (session.backendPhase === 'preparing') return { phase: 'preparing' };
  return undefined;
}

  if (session?.switching && !session.error) {
    return { ...owned, status: 'connecting', label: '上下文长度已满，正在处理…', connecting: { phase: 'switching' } };
  }
    const detail = connectingDetail(session);
    return {
      ...owned,
      status: 'connecting',
      label: connectingLabel(phase, session?.queuePosition),
      ...(detail !== undefined ? { connecting: detail } : {}),
    };
