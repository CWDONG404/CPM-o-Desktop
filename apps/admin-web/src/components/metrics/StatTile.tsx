/**
 * 时延统计瓦片（共享组件）：P50/P95 双值读出——时延分布优先分位数标注，
 * 不看平均值（UI 规范 §6.7）。数值走 utility 等宽字。
 * StatTileRow：一排时延瓦片；全部没有样本时合成一行「A · B · …：窗口内暂无样本」（IA 1015 · 09：同一句话不说四遍，指标名保留）。
 */
import { Card, Col, Row, Typography, type ColProps } from 'antd';
import type { ReactNode } from 'react';
import type { MetricStats } from '../../types/api';
import { FONT_UTILITY, TEXT_SECONDARY } from '../../theme/tokens';

export interface StatTileProps {
  title: string;
  stats: MetricStats;
}

/** 时延格式化（单位内嵌：≥10s 用秒，其余毫秒——避免 "15.0s"+"ms" 双单位拼接）。 */
function formatMs(value: number): string {
  if (value >= 10_000) return `${(value / 1000).toFixed(1)}s`;
  return `${Math.round(value)}ms`;
}

/** 窗口内没有样本时的说明（单张瓦片底部 / 整排合成的一行共用）。 */
export const NO_SAMPLES_TEXT = '窗口内暂无样本';

export function StatTile({ title, stats }: StatTileProps) {
  const empty = stats.count === 0;
  return (
    <Card size="small">
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        {title}
      </Typography.Text>
      {empty ? (
        <div style={{ fontFamily: FONT_UTILITY, fontSize: 20, color: TEXT_SECONDARY, marginTop: 4 }}>—</div>
      ) : (
        <div style={{ display: 'flex', gap: 16, marginTop: 4, alignItems: 'baseline' }}>
          <span style={{ fontFamily: FONT_UTILITY, fontSize: 22 }}>
            {formatMs(stats.p50)}
            <span style={{ fontSize: 12, color: TEXT_SECONDARY }}> P50</span>
          </span>
          <span style={{ fontFamily: FONT_UTILITY, fontSize: 16, color: TEXT_SECONDARY }}>
            {formatMs(stats.p95)}
            <span style={{ fontSize: 12 }}> P95</span>
          </span>
        </div>
      )}
      <Typography.Text type="secondary" style={{ fontSize: 11 }}>
        {empty ? NO_SAMPLES_TEXT : `样本 ${stats.count} · max ${formatMs(stats.max)}`}
      </Typography.Text>
    </Card>
  );
}

export interface StatTileItem {
  title: string;
  stats: MetricStats;
}

/** 整排都没有样本（count 全为 0；空列表不算）。 */
export function allStatsEmpty(items: readonly StatTileItem[]): boolean {
  return items.length > 0 && items.every((item) => item.stats.count === 0);
}

export interface StatTileRowProps {
  items: readonly StatTileItem[];
  /** 每张瓦片的栅格（缺省 xs=12 / lg=6，一排四张）。 */
  colProps?: ColProps;
}

/** 一排时延瓦片：有任一张有样本就逐张显示（没样本的那张照旧「—」）；全部为空合成一行，指标名都在。 */
export function StatTileRow({ items, colProps = { xs: 12, lg: 6 } }: StatTileRowProps) {
  if (allStatsEmpty(items)) {
    return (
      <Card size="small" className="cpm-stat-tiles-empty">
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {`${items.map((item) => item.title).join(' · ')}：${NO_SAMPLES_TEXT}`}
        </Typography.Text>
      </Card>
    );
  }
  return (
    <Row gutter={[12, 12]}>
      {items.map((item) => (
        <Col key={item.title} {...colProps}>
          <StatTile title={item.title} stats={item.stats} />
        </Col>
      ))}
    </Row>
  );
}

export interface CounterTileProps {
  title: string;
  value: ReactNode;
  /** 补充说明（一句话）。 */
  hint?: string;
}

/** 计数/占比瓦片（无分布语义的单值读出）。 */
export function CounterTile({ title, value, hint }: CounterTileProps) {
  return (
    <Card size="small">
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        {title}
      </Typography.Text>
      <div style={{ fontFamily: FONT_UTILITY, fontSize: 22, marginTop: 4 }}>{value}</div>
      {hint !== undefined && (
        <Typography.Text type="secondary" style={{ fontSize: 11 }}>
          {hint}
        </Typography.Text>
      )}
    </Card>
  );
}
