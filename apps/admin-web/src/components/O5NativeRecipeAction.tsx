/**
 * 「拉取原生配方」—— 语音模型（MiniCPM-o 5.5）配置卡片右上角的动作（安装引导的语音模型一步也用它）。
 *
 * 2026-09-02 排障定案：壳 / 参考音频与 checkpoint 训练线不匹配时模型全程 listen 永不开口，照抄正确配方即通。
 * 2026-10-02 起配方多来源：本发行自带的推荐来源（若注册了）/ 语音模型部署自报 / 自定义 URL（JSON 目录），
 * 弹窗里先选来源再选配方，预览新旧值后按组写入（见 o5-recipe/O5RecipeModal.tsx）。
 */
import { useState } from 'react';
import { CloudDownloadOutlined } from '@ant-design/icons';
import { Button } from 'antd';
import { useMessages } from '../i18n/messages';
import { O5RecipeModal } from './o5-recipe/O5RecipeModal';

export function O5NativeRecipeAction() {
  const t = useMessages().settings.o5Recipe;
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button icon={<CloudDownloadOutlined />} size="small" onClick={() => setOpen(true)} data-testid="o5-recipe-button">
        {t.button}
      </Button>
      {open && <O5RecipeModal onClose={() => setOpen(false)} />}
    </>
  );
}
