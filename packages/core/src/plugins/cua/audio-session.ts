import type { CuaPlanStream, CuaPromptLanguage } from './planner';
  /** 提示词 / 消息脚手架语言（按界面语言来；缺省 zh）。 */
  locale?: CuaPromptLanguage;
  /** 开口时触发（插件据此节流预热指令模式模型）。 */
      item.stream = this.deps.runner.startPlan(text, screen, { locale: this.deps.locale ?? 'zh' });
        locale: this.deps.locale ?? 'zh',
