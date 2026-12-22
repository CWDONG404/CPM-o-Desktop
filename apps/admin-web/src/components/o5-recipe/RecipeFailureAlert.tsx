/** 拉取 / 写入失败的提示：哪个来源、哪一步失败 + 出了什么事 + 下一步怎么办（技术细节放最后、字号小）。 */
import { Alert, Typography } from 'antd';
import { useMessages } from '../../i18n/messages';
import type { FailureView } from './recipeText';

export function RecipeFailureAlert({ view }: { view: FailureView }) {
  const t = useMessages().settings.o5Recipe;
  return (
    <Alert
      type="error"
      showIcon
      style={{ marginBottom: 16 }}
      message={view.title}
      description={
        <div data-testid="recipe-failure">
          <Typography.Paragraph style={{ marginBottom: 4 }}>{view.message}</Typography.Paragraph>
          <Typography.Paragraph strong style={{ marginBottom: view.detail !== undefined ? 4 : 0 }}>
            {t.nextStep(view.nextStep)}
          </Typography.Paragraph>
          {view.detail !== undefined && (
            <Typography.Text type="secondary" style={{ fontSize: 12, wordBreak: 'break-all' }}>
              {t.technicalDetail(view.detail)}
            </Typography.Text>
          )}
        </div>
      }
    />
  );
}
