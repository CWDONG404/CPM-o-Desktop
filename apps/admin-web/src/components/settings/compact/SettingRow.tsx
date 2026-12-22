/**
 * 设置行（唯一的行形态；用户反馈 10-10：「把开关或者选项名称放前面，开关和选项展示放后面」「解释太长，利用右侧一个解释面板」）：
 *
 *   <div class="cpm-row" role? data-key?>
 *     <span class="cpm-row-status" data-status />?        ← 可选状态点（诊断项）
 *     <div class="cpm-row-main"><span class="cpm-row-label">名称</span><span class="cpm-row-meta">[锁 / 配置文件 / ✓已保存 / 错误]</span></div>
 *     <div class="cpm-row-ctl">[控件]</div>               ← 控件在后、右对齐
 *   </div>
 *
 * - 行内不渲染说明文字：help 在 onMouseEnter / onFocusCapture 时 publish 到 useSettingsHelp（右侧解释面板），onMouseLeave / onBlurCapture 时 clear；
 * - 行高 36px（dense 32），hover 浅底；名称区 min-width 0 省略，控件区 flex: 0 0 auto；
 * - onClick 给出时整行可点（role=button + tabIndex 0 + Enter / 空格），用于「去处理 ›」一类的列表行。
 * 签名是与「模型与端点」组（components/settings/models）的契约，改动需双方同步。
 */
import type { KeyboardEvent, ReactNode } from 'react';
import { useSettingsHelp, type SettingsHelpEntry } from '../../../store/settingsHelp';
import './compact.css';

export type SettingRowStatus = 'ok' | 'warn' | 'fail' | 'off' | 'neutral';

export interface SettingRowProps {
  /** 名称（在前）。 */
  label: ReactNode;
  /** 控件（在后、右对齐）。 */
  control: ReactNode;
  /** 悬停 / 聚焦时发布到右侧解释面板，不在行内渲染。 */
  help?: string;
  /** 缺省用 label 的字符串形态。 */
  helpTitle?: string;
  helpMeta?: ReadonlyArray<{ label: string; value: string }>;
  /** 名称右侧的小标记（锁 / 配置文件 / ✓已保存 / 状态点）。 */
  meta?: ReactNode;
  /** 可选：名称前的状态点。 */
  status?: SettingRowStatus;
  /** 整行可点（列表行用）；有则 role=button + 键盘可达。 */
  onClick?: () => void;
  dense?: boolean;
  className?: string;
  'data-key'?: string;
}

/** label 的字符串形态（ReactNode 不是字符串 / 数字时用 helpTitle，再没有就空串）。 */
export function helpTitleOf(label: ReactNode, helpTitle: string | undefined): string {
  if (helpTitle !== undefined) return helpTitle;
  if (typeof label === 'string') return label;
  if (typeof label === 'number') return String(label);
  return '';
}

/** 行要发布的解释条目（help / helpMeta 都没有时 null = 悬停不改面板）。 */
export function helpEntryOf(props: Pick<SettingRowProps, 'label' | 'help' | 'helpTitle' | 'helpMeta'>): SettingsHelpEntry | null {
  const hasText = props.help !== undefined && props.help !== '';
  const hasMeta = props.helpMeta !== undefined && props.helpMeta.length > 0;
  if (!hasText && !hasMeta) return null;
  return {
    title: helpTitleOf(props.label, props.helpTitle),
    ...(hasText ? { text: props.help } : {}),
    ...(hasMeta ? { meta: props.helpMeta } : {}),
  };
}

export function SettingRow(props: SettingRowProps) {
  const { label, control, meta, status, onClick, dense, className } = props;
  const publish = useSettingsHelp((state) => state.publish);
  const clear = useSettingsHelp((state) => state.clear);
  const entry = helpEntryOf(props);
  const show = (): void => {
    if (entry !== null) publish(entry);
  };
  const hide = (): void => {
    if (entry !== null) clear();
  };
  const clickable = onClick !== undefined;
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!clickable) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onClick();
    }
  };
  const classes = ['cpm-row', dense === true ? 'cpm-row-dense' : '', clickable ? 'cpm-row-clickable' : '', className ?? ''].filter((part) => part !== '').join(' ');
  return (
    <div
      className={classes}
      data-key={props['data-key']}
      role={clickable ? 'button' : undefined}
      tabIndex={clickable ? 0 : undefined}
      onClick={onClick}
      onKeyDown={clickable ? onKeyDown : undefined}
      onMouseEnter={show}
      onMouseLeave={hide}
      onFocusCapture={show}
      onBlurCapture={hide}
    >
      {status !== undefined && <span className="cpm-row-status" data-status={status} aria-hidden />}
      <div className="cpm-row-main">
        <span className="cpm-row-label">{label}</span>
        {meta !== undefined && meta !== null && meta !== false && <span className="cpm-row-meta">{meta}</span>}
      </div>
      <div className="cpm-row-ctl">{control}</div>
    </div>
  );
}
