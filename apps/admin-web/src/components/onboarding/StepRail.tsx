/**
 * 引导向导 · 左侧步骤栏（自绘竖排）：序号圆点（当前=强调色实心，已过=浅底）+ 标题 + 一句话 + 体检状态小图标。
 * 状态图标来自就绪清单行（ok 绿勾 / off 灰减号 / warn 黄叹号 / fail 红叉；unknown 或说明页不画），保存后随体检刷新实时变化。
 * 任一步都可点击跳转（引导不是锁死的向导，回头改也方便）。步骤文案由父层 onboardingSteps(m.onboarding, …) 算好传入，状态词走 setupStateLabel。
 * 分岔：走「自己配置（进阶）」时，语音模型 / 任务模型两步挂在「接入模型」下面——圆点小一号，一条细竖线从接入模型的圆点连下来
 * （不缩进，标题列宽度不变；后端没有账户提供方、没有接入模型这一步时照旧平铺）。
 */
import type { ReactNode } from 'react';
import { CheckCircleFilled, CheckOutlined, CloseCircleFilled, ExclamationCircleFilled, MinusCircleOutlined } from '@ant-design/icons';
import { Tooltip } from 'antd';
import { useMessages } from '../../i18n/messages';
import { setupStateLabel, type SetupRowState } from '../setup/setupModel';
import { ACCENT, ACCENT_SOFT_BG, BORDER_SUBTLE, LINE_STRONG, ON_ACCENT, STATUS_CRITICAL, STATUS_OK, STATUS_WARNING, SURFACE_SUBTLE, TEXT_PRIMARY, TEXT_SECONDARY } from '../../theme/tokens';
import type { OnboardingStep } from './steps';

/** 状态小图标与颜色（unknown 不画；状态词见 setupStateLabel）。 */
const STATE_ICON: Partial<Record<SetupRowState, { icon: ReactNode; color: string }>> = {
  ok: { icon: <CheckCircleFilled />, color: STATUS_OK },
  off: { icon: <MinusCircleOutlined />, color: TEXT_SECONDARY },
  warn: { icon: <ExclamationCircleFilled />, color: STATUS_WARNING },
  fail: { icon: <CloseCircleFilled />, color: STATUS_CRITICAL },
};

export interface StepRailProps {
  steps: readonly OnboardingStep[];
  current: number;
  /** 与 steps 等长：每步的体检状态（说明页 / 体检没返回 → undefined）。 */
  states: ReadonlyArray<SetupRowState | undefined>;
  onSelect: (index: number) => void;
}

/** 分岔连线：在这一项里画哪一段（none = 不画；trunk = 接入模型圆点往下；mid = 贯穿；end = 从上连到圆点）。 */
export type BranchLine = 'none' | 'trunk' | 'mid' | 'end';

/** 每一项的分岔连线与「是否分支项」（纯函数，单测直接调）：只有组里有接入模型、且其后紧跟进阶分支项时才画。 */
export function branchLayout(steps: ReadonlyArray<Pick<OnboardingStep, 'kind' | 'branch'>>): Array<{ branch: boolean; line: BranchLine }> {
  const forked = steps.some((step) => step.kind === 'models');
  return steps.map((step, index) => {
    const nextIsBranch = steps[index + 1]?.branch === 'custom';
    if (!forked) return { branch: false, line: 'none' };
    if (step.kind === 'models') return { branch: false, line: nextIsBranch ? 'trunk' : 'none' };
    if (step.branch !== 'custom') return { branch: false, line: 'none' };
    return { branch: true, line: nextIsBranch ? 'mid' : 'end' };
  });
}

/**
 * 连线的各段（上下端越出按钮 2px，接上相邻项之间的空隙）：线不从圆点底下穿过（玻璃档的圆点底是半透明的），
 * 在圆点上下各留 2px 空。接入模型圆点 22px（半径 11），分支圆点 18px（半径 9）。
 */
const LINE_SEGMENTS: Record<Exclude<BranchLine, 'none'>, ReadonlyArray<{ top: number | string; bottom: number | string }>> = {
  trunk: [{ top: 'calc(50% + 13px)', bottom: -2 }],
  mid: [
    { top: -2, bottom: 'calc(50% + 11px)' },
    { top: 'calc(50% + 11px)', bottom: -2 },
  ],
  end: [{ top: -2, bottom: 'calc(50% + 11px)' }],
};

export function StepRail({ steps, current, states, onSelect }: StepRailProps) {
  const m = useMessages();
  const layout = branchLayout(steps);
  return (
    <ol className="cpm-onboarding-steps" style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
      {steps.map((step, index) => {
        const active = index === current;
        const passed = index < current;
        const state = states[index];
        const meta = state !== undefined ? STATE_ICON[state] : undefined;
        const stateText = state !== undefined ? setupStateLabel(state, m) : '';
        const { branch, line } = layout[index] ?? { branch: false, line: 'none' };
        const dot = branch ? 18 : 22;
        return (
          <li key={step.key}>
            <button
              type="button"
              aria-current={active ? 'step' : undefined}
              data-step={step.key}
              data-branch={branch ? 'custom' : undefined}
              onClick={() => onSelect(index)}
              style={{
                position: 'relative',
                width: '100%',
                display: 'grid',
                gridTemplateColumns: '22px 1fr 16px',
                gap: 10,
                alignItems: 'center',
                padding: '8px 10px',
                border: 0,
                borderRadius: 10,
                background: active ? ACCENT_SOFT_BG : 'transparent',
                color: TEXT_PRIMARY,
                cursor: 'pointer',
                textAlign: 'left',
                font: 'inherit',
              }}
            >
              {line !== 'none' &&
                LINE_SEGMENTS[line].map((segment, part) => (
                  <span
                    key={part}
                    aria-hidden
                    className="cpm-onboarding-branch-line"
                    style={{ position: 'absolute', left: 20, width: 2, borderRadius: 1, background: LINE_STRONG, ...segment }}
                  />
                ))}
              <span
                aria-hidden
                style={{
                  position: 'relative',
                  justifySelf: 'center',
                  width: dot,
                  height: dot,
                  borderRadius: '50%',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: branch ? 10.5 : 11.5,
                  fontWeight: 600,
                  background: active ? ACCENT : passed ? ACCENT_SOFT_BG : SURFACE_SUBTLE,
                  color: active ? ON_ACCENT : passed ? ACCENT : TEXT_SECONDARY,
                  border: `1px solid ${active ? ACCENT : BORDER_SUBTLE}`,
                }}
              >
                {passed ? <CheckOutlined style={{ fontSize: 10 }} /> : index}
              </span>
              <span style={{ minWidth: 0 }}>
                <span style={{ display: 'block', fontSize: 13, fontWeight: active ? 600 : 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{step.title}</span>
                <span style={{ display: 'block', fontSize: 11, color: TEXT_SECONDARY, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{step.brief}</span>
              </span>
              {meta !== undefined ? (
                <Tooltip title={stateText} placement="right">
                  <span aria-label={stateText} style={{ color: meta.color, fontSize: 14, display: 'inline-flex' }}>{meta.icon}</span>
                </Tooltip>
              ) : (
                <span />
              )}
            </button>
          </li>
        );
      })}
    </ol>
  );
}
