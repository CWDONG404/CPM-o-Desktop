/**
 * 回放页右栏「切换记录」卡：这次会话每一次「接到新连接」的记录（GET /sessions/:id/rotations，TanStack Query）。
 * 每条一行：时间 · 第 N → N+1 段 · 记忆方案 · 触发来源 · 用时 · 记忆字数；点「查看内容」展开记忆全文 / 最近原文 / 后台任务段
 * （长文用 CollapsibleText 折叠，纯文本保留换行）。失败的一次照实标「失败」并给原因；切换时没拿到用户原话也如实注明。
 * 插件未装载（503）→「功能未就绪」、没有记录 →「没有切换过连接」，都收成标题后面一句的一行卡（hideWhenEmpty 时整张不出）。
 * 文案全部走 i18n（rotation 域）。
 */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Tag } from 'antd';
import type { SessionRotationRecord } from '@cpmo/protocol';
import { listRotations } from '../../api/rotation';
import { formatClock } from '../../api/sessions';
import { useMessages } from '../../i18n/messages';
import { CollapsibleText } from '../CollapsibleText';
import { ACCENT, BG_CONTAINER, BORDER_SUBTLE, FONT_UTILITY, STATUS_CRITICAL, SURFACE_SUBTLE, TEXT_SECONDARY } from '../../theme/tokens';

const cardStyle: React.CSSProperties = { background: BG_CONTAINER, border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 14, padding: '14px 16px' };
const lineCardStyle: React.CSSProperties = { ...cardStyle, padding: '10px 16px' };
/** 记忆全文等长文的折叠阈值（右栏窄，比活动流更早折叠）。 */
const SECTION_COLLAPSE_CHARS = 160;
const SECTION_COLLAPSE_LINES = 4;

function secondsOf(ms: number): string {
  return (ms / 1000).toFixed(1);
}

export function RotationRecordsCard({ sessionId, hideWhenEmpty = false }: { sessionId: string; /** 没有记录 / 读不到 / 还在取时整张不出（空会话页用）。 */ hideWhenEmpty?: boolean }) {
  const words = useMessages().rotation.replay;
  const query = useQuery({ queryKey: ['session', sessionId, 'rotations'], queryFn: () => listRotations(sessionId), retry: false });
  const records = query.data ?? [];
  if (records.length === 0) {
    if (hideWhenEmpty) return null;
    // 读不到（插件未装载 503 等）与没有记录都收成一行：标题 + 一句说明
    const note = query.isError ? words.unavailable : !query.isLoading ? words.empty : undefined;
    return (
      <div className="cpm-card cpm-rotation-records-empty" style={lineCardStyle}>
        <span style={{ fontSize: 13, fontWeight: 600 }}>{words.title}</span> {note !== undefined && <span style={{ color: TEXT_SECONDARY, fontSize: 11 }}>{note}</span>}
      </div>
    );
  }
  return (
    <div className="cpm-card" style={cardStyle}>
      <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>
        {words.title} <span style={{ fontWeight: 400, color: TEXT_SECONDARY, fontSize: 11 }}>{words.count(records.length)}</span>
      </div>
      {records.map((record) => (
        <RotationRecordRow key={record.id} record={record} />
      ))}
    </div>
  );
}

function RotationRecordRow({ record }: { record: SessionRotationRecord }) {
  const m = useMessages().rotation;
  const words = m.replay;
  const [open, setOpen] = useState(false);
  const failed = record.outcome === 'failed';
  const sections: Array<{ key: 'memory' | 'delta' | 'tasks'; text: string }> = [
    { key: 'memory', text: record.memoryText },
    { key: 'delta', text: record.deltaText },
    { key: 'tasks', text: record.tasksText },
  ];
  return (
    <div style={{ borderTop: `1px solid ${BORDER_SUBTLE}`, padding: '8px 0', fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <span style={{ fontFamily: FONT_UTILITY, color: TEXT_SECONDARY }}>{formatClock(record.createdAt)}</span>
        <span style={{ fontWeight: 600 }}>{words.item(record.fromGeneration, record.toGeneration)}</span>
        <Tag color={failed ? 'red' : 'green'} style={{ marginInlineEnd: 0, fontSize: 10, lineHeight: '16px' }}>
          {failed ? words.outcome.failed : words.outcome.switched}
        </Tag>
      </div>
      <div style={{ color: TEXT_SECONDARY, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <span>{m.strategy[record.strategy]}</span>
        <span>{m.trigger[record.trigger]}</span>
        <span>{words.latency(secondsOf(record.compressMs + record.cutoverMs))}</span>
        <span>{words.memoryChars(record.memoryChars)}</span>
        <span>{words.deltaChars(record.deltaChars)}</span>
        {record.model !== '' && <span style={{ fontFamily: FONT_UTILITY }}>{words.model(record.model)}</span>}
      </div>
      {record.transcriptMissing && <div style={{ color: TEXT_SECONDARY }}>{words.transcriptMissing}</div>}
      {failed && record.error !== undefined && <div style={{ color: STATUS_CRITICAL }}>{words.error(record.error)}</div>}
      <a onClick={() => setOpen((prev) => !prev)} style={{ color: ACCENT, fontSize: 12, alignSelf: 'flex-start' }}>
        {open ? words.hideDetail : words.showDetail}
      </a>
      {open && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, background: SURFACE_SUBTLE, borderRadius: 8, padding: '8px 10px' }}>
          {sections.map((section) => (
            <div key={section.key}>
              <div style={{ fontSize: 11, color: TEXT_SECONDARY, marginBottom: 2 }}>{words.sections[section.key]}</div>
              {section.text.trim() === '' ? (
                <span style={{ color: TEXT_SECONDARY }}>{words.sectionEmpty}</span>
              ) : (
                <CollapsibleText text={section.text} markdown={false} chars={SECTION_COLLAPSE_CHARS} lines={SECTION_COLLAPSE_LINES} fontSize={12} expandLabel={words.expand} collapseLabel={words.collapse} fadeTo={SURFACE_SUBTLE} />
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
