/**
 * 能力页 · 子智能体区块：档位卡（AgentProfilesPanel：本机检测 / 运行模式 / 提问审批 / 启用，含适配器预热）从设置页搬到这里，
 * 成为唯一可编辑处；能力页 › 设置 › 子智能体 只留档位覆盖的原始 JSON（模型 / 权限 / 端点等细粒度覆盖）与并发上限，并有「去能力页」提示。
 * 10-15 改版：整块挪进「子智能体」tab（AgentProfilesPanel 内部不改）；区块锚点 id 由 tab 容器承担。
 * 10-16（X2）：「去配置（agent-runner）」打开本页设置抽屉并落到 agent-runner（档位覆盖 JSON / 默认档位 / 并发上限的家在能力页）。
 */
import { Typography } from 'antd';
import { SectionCard } from '../SectionCard';
import { AgentProfilesPanel } from '../settings/AgentProfilesPanel';
import { FeatureSettingsLink } from '../settings/feature/FeatureSettingsLink';
import { useMessages } from '../../i18n/messages';

export function AgentsSection() {
  const t = useMessages().capabilities.agents;
  return (
    <SectionCard title={t.title} hint={t.hint}>
      <AgentProfilesPanel />
      <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 12, marginBottom: 0 }}>
        {t.settingsNote}
        <FeatureSettingsLink namespace="agent-runner" style={{ marginInlineStart: 4 }}>
          {t.settingsLink}
        </FeatureSettingsLink>
      </Typography.Paragraph>
    </SectionCard>
  );
}
