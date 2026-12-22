import type { ConnectingDetail } from '../pet/status';
  /** 端点描述（含协议）；未配置 / 读不到配置时为空串。 */
/**
 * 连接中细分（排队 / 模型准备中 / 上下文处理中）的一句话：与状态条、会话标签同一套词表
 * （label.queued / preparing / switching + queue 换算）。词表由调用方按当前界面语言传入（纯函数，便于单测）。
 * 网关没给的项不写：位置 / 队列长度 / 预计等待，给了哪项写哪项；0 / 负数秒的估算不写。
 */
export function voiceLinkConnectingText(detail: ConnectingDetail, words: Pick<Messages['shell']['voiceLink'], 'label' | 'queue'>): string {
  const { label } = words;
  if (detail.phase === 'switching') return label.switching;
  if (detail.phase === 'preparing') return label.preparing;
  // 位置从 1 数（0 = 网关已分配，不会出现在排队阶段——出现了也不写「第 0 位」）
  const position = detail.queuePosition !== undefined && detail.queuePosition >= 1 ? detail.queuePosition : undefined;
  const wait = queueWaitText(detail.queueEstimatedWaitSeconds, words);
  return label.queued({
    ...(position !== undefined ? { position } : {}),
    ...(detail.queueLength !== undefined && detail.queueLength >= 1 ? { length: detail.queueLength } : {}),
    ...(wait !== undefined ? { wait } : {}),
  });
}

      if (link.switching) return voiceLinkConnectingText({ phase: 'switching' }, words);
        return voiceLinkConnectingText(
          {
            phase: 'queued',
            queuePosition: link.queuePosition,
            queueLength: link.queueLength,
            queueEstimatedWaitSeconds: link.queueEstimatedWaitSeconds,
          },
          words,
        );
        if (link.catchUp === undefined) return voiceLinkConnectingText({ phase: 'preparing' }, words);
