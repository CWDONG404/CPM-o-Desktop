/**
 * 引导向导 · 第 0 步 欢迎页：说清要配的四件事、大约多久、随时可跳过、以后从哪再跑；
 * 单独一行「语言」+ 切换器，首次打开就能换语言（切换即时生效）。
 * 从设置页重跑（?restart=1）时标题改为「重新走一遍配置」。
 */
import type { ReactNode } from 'react';
import { AudioOutlined, FileSearchOutlined, RobotOutlined, SoundOutlined } from '@ant-design/icons';
import { Button, Typography } from 'antd';
import { LocaleSwitcher } from '../../../i18n/LocaleSwitcher';
import { useMessages, type Messages } from '../../../i18n/messages';
import { ACCENT, ACCENT_SOFT_BG, BORDER_SUBTLE, FONT_DISPLAY, TEXT_PRIMARY, TEXT_SECONDARY } from '../../../theme/tokens';

type EssentialKey = keyof Messages['onboarding']['welcome']['essentials'];

/** 四件事的图标（文案在 m.onboarding.welcome.essentials.<key>）。 */
const ESSENTIAL_ICONS: ReadonlyArray<{ key: EssentialKey; icon: ReactNode }> = [
  { key: 'voice', icon: <AudioOutlined /> },
  { key: 'brain', icon: <RobotOutlined /> },
  { key: 'asr', icon: <SoundOutlined /> },
  { key: 'embedding', icon: <FileSearchOutlined /> },
];

export interface WelcomeStepProps {
  /** 重跑引导进来（设置 › 模型与端点 › 运行引导 / 设置 › 关于与更新 › 重新运行安装引导，?restart=1）。 */
  restart: boolean;
  onStart: () => void;
  onLater: () => void;
}

export function WelcomeStep({ restart, onStart, onLater }: WelcomeStepProps) {
  const m = useMessages();
  const w = m.onboarding.welcome;
  return (
    <div className="cpm-onboarding-welcome" style={{ textAlign: 'center', padding: '12px 8px 4px' }}>
      <Typography.Title level={2} style={{ fontFamily: FONT_DISPLAY, fontWeight: 500, fontSize: 30, margin: '0 0 12px', color: TEXT_PRIMARY }}>
        {restart ? w.titleRestart : w.title}
      </Typography.Title>
      <Typography.Paragraph style={{ color: TEXT_SECONDARY, fontSize: 14, lineHeight: 1.8, maxWidth: 520, margin: '0 auto 24px' }}>
        {restart ? w.leadRestart : w.lead}
        {w.body}
      </Typography.Paragraph>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10, maxWidth: 520, margin: '0 auto 20px', textAlign: 'left' }}>
        {ESSENTIAL_ICONS.map((item) => {
          const text = w.essentials[item.key];
          return (
            <div key={item.key} data-essential={item.key} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 12px', borderRadius: 10, background: ACCENT_SOFT_BG }}>
              <span style={{ color: ACCENT, fontSize: 18, display: 'inline-flex' }}>{item.icon}</span>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 13, fontWeight: 600, color: TEXT_PRIMARY }}>{text.title}</div>
                <div style={{ fontSize: 12, color: TEXT_SECONDARY }}>{text.note}</div>
              </div>
            </div>
          );
        })}
      </div>

      {/* 语言行：标签 + 切换器（切换即时生效，不需要刷新） */}
      <div
        className="cpm-onboarding-language"
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, maxWidth: 520, margin: '0 auto 28px', padding: '10px 12px', borderTop: `1px solid ${BORDER_SUBTLE}`, borderBottom: `1px solid ${BORDER_SUBTLE}` }}
      >
        <span style={{ fontSize: 13, fontWeight: 600, color: TEXT_PRIMARY }}>{m.common.language.label}</span>
        <LocaleSwitcher size="small" style={{ minWidth: 200 }} />
      </div>

      <div style={{ display: 'flex', gap: 10, justifyContent: 'center' }}>
        <Button type="primary" size="large" onClick={onStart} style={{ minWidth: 140 }}>
          {w.start}
        </Button>
        <Button size="large" onClick={onLater}>
          {m.common.later}
        </Button>
      </div>
    </div>
  );
}
