import { z } from 'zod';
import { ConfigurablePlugin, defineConfigSpec } from '../../services/configurable';

/**
 */
export const foregroundArchiveConfigSpec = defineConfigSpec({
  namespace: 'foreground-archive',
  uiHints: {
    enabled: {
      label: '启用原始存档',
      tier: 'common',
    },
  },
});

class ForegroundArchiveSettings extends ConfigurablePlugin<typeof foregroundArchiveConfigSpec.schema> {
    super(ctx, foregroundArchiveConfigSpec);
  }
}
    this.enabled = options.enabled ?? (() => true);
    if (!sessionId || this.stopped || !this.enabled()) return;
          // 媒体键：v3 / 交互面老键 + semantic-v4（append 的 audio_base64、fc=false 垫片 voice.*_base64、
            key.endsWith('_base64') || (key === 'data' && (object.type === 'image.input' || object.source === 'base64')))]));

  /** 删除会话时删掉它的存档目录（等在途写入落完；与开关无关，关着时也删以前存下的）。会话 id 不合法就跳过。 */
  async remove(sessionId: string): Promise<void> {
    await this.flush(sessionId);
    this.writers.delete(sessionId);
    await fs.rm(path.join(this.root, sessionId), { recursive: true, force: true });
  }
export const inject = ['configCenter', 'configRegistry'];
