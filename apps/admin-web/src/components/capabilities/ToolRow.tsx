/**
 * 能力页工具行与分组小标题（前台 / 后台 / 热注册 tab 共用）。
 * 行结构：工具名（mono，可聚焦按钮）+ 描述首句（ellipsis，悬停看全文）+ 状态 / 徽标 + 一个主开关；
 * 点行（开关区除外）打开工具详情抽屉。行 id = tool-<name>（只在当前 tab 里唯一），深链据此滚动高亮。
 * 描述按当前语言走 i18n/tools 覆盖层（内建工具有译文就显示译文，其余照服务端原文）。
 */
import { Typography } from 'antd';
import type { MouseEvent, ReactNode } from 'react';
import { useMessages } from '../../i18n/messages';
import { useToolDescription } from '../../i18n/tools';
import { toolAnchor } from '../settings/capabilityHomes';
import { firstSentence } from '../settings/search/searchModel';
import './capabilities.css';

/** 描述首句最多多长（再长靠 ellipsis；悬停 tooltip 给全文）。 */
const DESCRIPTION_MAX = 160;

export interface ToolRowProps {
  name: string;
  description: string;
  /** 名称后的小标记（来源 tag 等）。 */
  nameExtra?: ReactNode;
  /** 状态 / 徽标区。 */
  meta?: ReactNode;
  /** 主开关（点它不打开抽屉）。 */
  control?: ReactNode;
  /** 行下方的次级行（关联开关）。 */
  children?: ReactNode;
  onOpen?: (name: string) => void;
}

const stop = (event: MouseEvent): void => event.stopPropagation();

export function ToolRow({ name, description, nameExtra, meta, control, children, onOpen }: ToolRowProps) {
  const m = useMessages();
  const shown = useToolDescription(name, description);
  const open = (): void => onOpen?.(name);
  const summary = firstSentence(shown, DESCRIPTION_MAX);
  return (
    <>
      <div className="cap-row" id={toolAnchor(name)} data-tool={name} onClick={open}>
        <div className="cap-row-name">
          <button
            type="button"
            className="cap-row-open"
            aria-label={m.capabilities.row.open(name)}
            onClick={(event) => {
              event.stopPropagation();
              open();
            }}
          >
            {name}
          </button>
          {nameExtra}
        </div>
        <Typography.Text type="secondary" className="cap-row-desc" ellipsis={{ tooltip: shown === '' ? undefined : shown }}>
          {summary}
        </Typography.Text>
        <div className="cap-row-meta">{meta}</div>
        <div className="cap-row-control" onClick={stop}>
          {control}
        </div>
      </div>
      {children}
    </>
  );
}

export interface ToolGroupProps {
  title: string;
  hint?: string;
  count: number;
  children: ReactNode;
  /** 分组容器 id（可选；深链只用行 id）。 */
  id?: string;
}

export function ToolGroup({ title, hint, count, children, id }: ToolGroupProps) {
  return (
    <section className="cap-group" id={id} data-group={id}>
      <div className="cap-group-head">
        <span className="cap-group-title">{title}</span>
        <span className="cap-group-count">{count}</span>
        {hint !== undefined && (
          <span className="cap-group-hint" title={hint}>
            {hint}
          </span>
        )}
      </div>
      {children}
    </section>
  );
}
