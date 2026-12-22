/**
 * 部署自报来源的附加信息（只供核对，不写入）：部署默认任务提示词、工具面与委派分布推断、fc_board 原样 JSON；
 * semantic-v4 部署没有 recipe / fc_board，改给 GET <端点>/v1/info 的原样 JSON（摘要在说明行 info.detail，由 core 拼好）。
 */
import { Collapse, Space, Tag, Typography } from 'antd';
import type { O5RecipeDeploymentInfo } from '../../types/api';
import { useMessages } from '../../i18n/messages';

const JSON_INDENT = 2;
const RAW_PREVIEW_MAX_HEIGHT = 240;

export function DeploymentInfo({ info }: { info: O5RecipeDeploymentInfo }) {
  const t = useMessages().settings.o5Recipe.deployment;
  const recipe = info.recipe;
  if (recipe === undefined && info.fcBoard === undefined && info.v4Info === undefined) return null;
  return (
    <Collapse
      size="small"
      style={{ marginBottom: 16 }}
      items={[
        {
          key: 'deployment',
          label: t.title,
          children: (
            <Space direction="vertical" size={8} style={{ width: '100%' }}>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {info.detail}
              </Typography.Text>
              {recipe !== undefined && recipe.taskPrompt !== '' && (
                <div>
                  <Typography.Text strong>{t.taskPrompt}</Typography.Text>
                  <Typography.Paragraph style={{ whiteSpace: 'pre-wrap', marginBottom: 0, fontSize: 12 }}>{recipe.taskPrompt}</Typography.Paragraph>
                </div>
              )}
              {recipe !== undefined && (
                <div>
                  <Typography.Text strong>{t.delegation}</Typography.Text>
                  <div>
                    {t.toolSurface}
                    {recipe.toolNames.length > 0 ? recipe.toolNames.map((name) => <Tag key={name}>{name}</Tag>) : <Typography.Text type="secondary">{t.notReported}</Typography.Text>}
                  </div>
                  <Typography.Text type={recipe.delegationDistribution === 'control_send' ? 'warning' : 'secondary'} style={{ fontSize: 12 }}>
                    {recipe.delegationHint}
                  </Typography.Text>
                </div>
              )}
              {info.fcBoard !== undefined && (
                <div>
                  <Typography.Text strong>{t.fcBoard}</Typography.Text>
                  <pre style={{ maxHeight: RAW_PREVIEW_MAX_HEIGHT, overflow: 'auto', margin: 0, fontSize: 12 }}>{JSON.stringify(info.fcBoard.raw, null, JSON_INDENT)}</pre>
                </div>
              )}
              {info.v4Info !== undefined && (
                <div data-v4-info={info.v4Info.infoUrl}>
                  <Typography.Text strong>{t.v4Info}</Typography.Text>
                  <pre style={{ maxHeight: RAW_PREVIEW_MAX_HEIGHT, overflow: 'auto', margin: 0, fontSize: 12 }}>{JSON.stringify(info.v4Info.raw, null, JSON_INDENT)}</pre>
                </div>
              )}
            </Space>
          ),
        },
      ]}
    />
  );
}
