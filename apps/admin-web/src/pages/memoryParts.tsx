/**
 * 记忆页（pages/MemoryPage）的小件：术语释义 TermHint、L1 token 预算条、命名空间说明弹层。
 * 指向记忆参数的链接（调预算 / 记忆命名空间 / 琐碎任务不提炼）都打开本页设置抽屉并落到字段（FeatureSettingsLink）。
 */
import type { ReactNode } from 'react';
import { Modal, Tag, Tooltip, Typography } from 'antd';
import { FeatureSettingsLink } from '../components/settings/feature/FeatureSettingsLink';
import { useMessages } from '../i18n/messages';
import { BORDER_SUBTLE, FONT_UTILITY, STATUS_WARNING, STATUS_WARNING_FILL, SURFACE_SUBTLE, TEXT_SECONDARY } from '../theme/tokens';

const mono = { fontFamily: FONT_UTILITY, fontSize: 12 } as const;

/** 术语就地释义：虚下划线 + tooltip（术语保留不改名）。 */
export function TermHint({ hint, children }: { hint: string; children: ReactNode }) {
  return (
    <Tooltip title={hint}>
      <span style={{ borderBottom: `1px dotted ${TEXT_SECONDARY}`, cursor: 'help' }}>{children}</span>
    </Tooltip>
  );
}

/**
 * L1 token 预算条（超限用警告状态色+文字，不只靠颜色）。预算 = 配置 memory.l1TokenBudget；
 * 配置还没取到 / 取不到时只报已用量并如实说明，不拿默认值冒充。
 */
export function TokenBudgetBar({ used, budget, budgetError }: { used: number; budget: number | undefined; budgetError: boolean }) {
  const words = useMessages().memory.budget;
  const over = budget !== undefined && used > budget;
  const ratio = budget !== undefined ? Math.min(1, used / budget) : 0;
  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8, marginBottom: 4 }}>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {words.label} ·{' '}
          <FeatureSettingsLink namespace="memory" field="l1TokenBudget">
            {words.adjust}
          </FeatureSettingsLink>
        </Typography.Text>
        <Typography.Text className="cpm-l1-budget" style={{ ...mono, color: over ? STATUS_WARNING : TEXT_SECONDARY }}>
          {budget !== undefined
            ? over
              ? words.usageOver(used, budget)
              : words.usage(used, budget)
            : words.usageUnknown(used, budgetError ? words.unavailable : words.loading)}
        </Typography.Text>
      </div>
      {budget !== undefined && (
        <div
          role="meter"
          aria-valuemin={0}
          aria-valuemax={budget}
          aria-valuenow={used}
          aria-label={words.meterAria}
          style={{ height: 8, borderRadius: 4, background: SURFACE_SUBTLE, border: `1px solid ${BORDER_SUBTLE}`, overflow: 'hidden' }}
        >
          <div style={{ width: `${Math.round(ratio * 100)}%`, height: '100%', background: over ? STATUS_WARNING_FILL : '#8a8a8a' }} />
        </div>
      )}
    </div>
  );
}

/** 命名空间说明弹层（页面级入口：什么是记忆域、页面怎么切、API 怎么按请求自选）。 */
export function NamespaceHelpModal({ open, onClose, namespace }: { open: boolean; onClose: () => void; namespace: string }) {
  const where = useMessages().pageSettings.where;
  return (
    <Modal open={open} onCancel={onClose} footer={null} width={640} title="记忆命名空间是什么">
      <Typography.Paragraph>
        记忆命名空间是记忆的<b>隔离域</b>：L1/L2 的写入、列表、语音模型注入、混合检索（BM25+向量）
        全部只在当前域内进行，域与域之间互不可见。当前页面展示的是
        <Tag style={{ marginLeft: 6 }}>{namespace}</Tag> 域的记忆。
      </Typography.Paragraph>
      <Typography.Paragraph>
        <b>三种用法：</b>
      </Typography.Paragraph>
      <ul style={{ paddingLeft: 20, lineHeight: 1.9 }}>
        <li>
          <b>共同记忆（默认）</b>：所有会话与任务共用 <Tag>default</Tag> 域——任务提炼、笔记、用户画像
          互相可见、长期沉淀。
        </li>
        <li>
          <b>测试 / 联调隔离</b>：在
          <FeatureSettingsLink namespace="memory" field="namespace" onClick={onClose}>
            {where.memoryNamespace}
          </FeatureSettingsLink>
          切到独立域
          （如 <Typography.Text code>test-0903</Typography.Text>），试验产生的记忆绝不污染共同记忆；切回即恢复，热生效。
        </li>
        <li>
          <b>请求级自选（对外 API）</b>：调用方按项目自主决定走哪个域——
          <Typography.Text code>POST /api/v1/brain/tasks</Typography.Text> 或
          <Typography.Text code>POST /api/v1/brain/sessions</Typography.Text> 传
          <Typography.Text code>{'{"memoryNamespace":"my-project"}'}</Typography.Text>，
          该任务/会话内的记忆检索与沉淀（提炼、笔记、画像）全部只在该域；不传则用共同记忆。
          会话传一次各轮继承。详见 <a href="/api/v1/brain/docs" target="_blank" rel="noreferrer">接口文档</a>。
        </li>
      </ul>
      <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 0 }}>
        另配「琐碎任务不提炼」开关（
        <FeatureSettingsLink namespace="memory" field="distillSkipTrivial" onClick={onClose}>
          {where.memoryCenter}
        </FeatureSettingsLink>
        ）：单轮且内容很短的任务不沉淀长期记忆，防跨任务噪声。
      </Typography.Paragraph>
    </Modal>
  );
}
