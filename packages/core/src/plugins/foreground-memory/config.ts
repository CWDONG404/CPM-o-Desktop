import { z } from 'zod';
import { defineConfigSpec } from '../../services/configurable';
import type { ConfigService } from '../../services/config';

export const foregroundMemoryConfigSpec = defineConfigSpec({
  namespace: 'foreground-memory', label: '前台文本记忆',
  description: '复用后台模型配置，独立执行定时文本压缩；输入本轮原文和有限历史摘要，事件明细独立存储。',
  schema: z.object({
    intervalMs: z.number().int().min(1000).max(60_000),
    windowMs: z.number().int().min(1000).max(3_600_000),
    maxInputChars: z.number().int().min(256).max(100_000),
    maxSummaryChars: z.number().int().min(128).max(20_000),
    historySummaryLimit: z.number().int().min(0).max(20),
    maxHistoryChars: z.number().int().min(0).max(20_000),
    maxOutputTokens: z.number().int().min(64).max(16_384),
    timeoutMs: z.number().int().min(1000).max(180_000),
    retryMs: z.number().int().min(1000).max(300_000),
    photoCaptionEnabled: z.boolean(),
    photoCaptionTimeoutMs: z.number().int().min(5000).max(180_000),
  }),
  defaults: {
    intervalMs: 5000, windowMs: 300_000,
    maxInputChars: 12_000, maxSummaryChars: 4000,
    historySummaryLimit: 4, maxHistoryChars: 4000,
    maxOutputTokens: 2048, timeoutMs: 30_000, retryMs: 15_000,
    photoCaptionEnabled: true, photoCaptionTimeoutMs: 60_000,
  },
  uiHints: {
    intervalMs: { label: '巡检间隔（毫秒）', help: '检查到期窗口、剩余批次和失败重试，不改变压缩周期。', tier: 'advanced' },
    windowMs: { label: '压缩周期（毫秒）', help: '默认 300000（300 秒）；到期固定原文截止点，分批处理该窗口。没有新增原文不调用模型。', tier: 'common' },
    maxInputChars: { label: '单批原文字符上限', help: '长窗口分批处理，不截断尾部；不含历史摘要和提示词。', tier: 'advanced' },
    maxSummaryChars: { label: '单批事件 JSON 字符上限', help: '限制本批事件与摘要输出，不限制数据库累计事件数量。', tier: 'common' },
    historySummaryLimit: { label: '历史摘要条数', help: '最多携带最近几批摘要及关联事件 ID；不发送历史事件明细。0 不携带历史。', tier: 'common' },
    maxHistoryChars: { label: '历史摘要 JSON 字符上限', help: '历史资料总预算；只选能完整放入的摘要，不截断摘要内容。', tier: 'advanced' },
    maxOutputTokens: { label: '模型输出 token 上限', help: '压缩请求的 max_tokens；输出截断不提交游标。', tier: 'advanced' },
    timeoutMs: { label: '请求超时（毫秒）', help: '压缩请求独立超时，交互和后台工具继续执行。', tier: 'advanced' },
    retryMs: { label: '失败重试基准（毫秒）', help: '指数退避，最长 5 分钟；失败保留事件和未压缩原文。', tier: 'advanced' },
    photoCaptionEnabled: {
      label: '照片进入记忆',
      help: '前台拍照后，把照片发给任务模型（brain 端点）生成内容描述，写入会话转写，随后压缩为带照片引用的事件，前后台都能检索。' +
        '需要任务模型支持图像输入；失败只记一条「内容未识别」，不影响拍照。关闭后照片照常保存，但不发给模型、不进记忆。',
      tier: 'common',
    },
    photoCaptionTimeoutMs: { label: '看图描述超时（毫秒）', help: '单张照片描述请求的超时；超时记为未识别，不重试。', tier: 'advanced' },
  },
});

export function migrateForegroundMemoryDefaults(service: ConfigService): void {
  if (!service.hasFile('foreground-memory', 'windowMs') && service.dbVersion('foreground-memory', 'windowMs') === 1 &&
      service.getDb('foreground-memory', 'windowMs') === 180_000) service.migrateValue('foreground-memory', 'windowMs', 300_000);
}
