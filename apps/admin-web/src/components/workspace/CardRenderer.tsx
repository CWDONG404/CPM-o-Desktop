/** Browser renderer for the six show_card v2 variants. */
import { CheckCircleFilled } from '@ant-design/icons';
import React from 'react';
import type { CardSpecLike, CardTone, FeedbackAnimation } from '@cpmo/protocol';
import { normalizeCard } from '../../store/cards';
import {
  ACCENT,
  ACCENT_SOFT_BG,
  BG_CONTAINER,
  BORDER_SUBTLE,
  RADIUS_BASE,
  STATUS_CRITICAL,
  STATUS_CRITICAL_BG,
  STATUS_OK,
  STATUS_OK_BG,
  STATUS_WARNING,
  STATUS_WARNING_BG,
  SURFACE_SUBTLE,
  TEXT_PRIMARY,
  TEXT_SECONDARY,
} from '../../theme/tokens';
import { MapCardView } from './MapCardView';

const TONE_STYLES: Record<CardTone, { color: string; background: string }> = {
  neutral: { color: TEXT_SECONDARY, background: SURFACE_SUBTLE },
  info: { color: '#1d4ed8', background: '#eff6ff' },
  success: { color: STATUS_OK, background: STATUS_OK_BG },
  warning: { color: STATUS_WARNING, background: STATUS_WARNING_BG },
  danger: { color: STATUS_CRITICAL, background: STATUS_CRITICAL_BG },
  brand: { color: ACCENT, background: ACCENT_SOFT_BG },
};

const WEATHER_EMOJI: Record<string, string> = {
  sunny: '☀️',
  clear: '🌙',
  cloudy: '⛅',
  overcast: '☁️',
  rain: '🌧️',
  showers: '🌦️',
  thunder: '⛈️',
  snow: '❄️',
  fog: '🌫️',
  wind: '💨',
};

function toneOf(tone: CardTone | null): { color: string; background: string } {
  return TONE_STYLES[tone ?? 'brand'];
}

function CardShell({
  children,
  background,
  borderColor,
  wide = false,
}: {
  children: React.ReactNode;
  background?: string;
  borderColor?: string;
  wide?: boolean;
}): React.ReactElement {
  return (
    <div
      data-testid="show-card"
      style={{
        border: `1px solid ${borderColor ?? BORDER_SUBTLE}`,
        borderRadius: RADIUS_BASE,
        background: background ?? BG_CONTAINER,
        padding: '10px 12px',
        marginTop: 6,
        width: '100%',
        boxSizing: 'border-box',
        maxWidth: wide ? 600 : 520,
        minWidth: 0,
        overflow: 'hidden',
      }}
    >
      {children}
    </div>
  );
}

function CardTitle({ text, color }: { text: string; color?: string }): React.ReactElement | null {
  if (text.trim() === '') return null;
  return <div style={{ fontSize: 12, fontWeight: 600, color: color ?? TEXT_PRIMARY, marginBottom: 6 }}>{text}</div>;
}

function FeedbackAnimationView({ name }: { name: FeedbackAnimation }): React.ReactElement {
  if (name === 'success') {
    return <CheckCircleFilled className="cpm-card-feedback-success" aria-label="完成" />;
  }
  return (
    <span className={`cpm-card-feedback-animation cpm-card-feedback-${name}`} aria-label={name}>
      <i />
      <i />
      <i />
    </span>
  );
}

export function CardRenderer({ card: raw }: { card: unknown }): React.ReactElement | null {
  const card = normalizeCard(raw);
  if (card === null) return null;

  switch (card.type) {
    case 'text': {
      const tone = toneOf(card.tone);
      return (
        <CardShell background={tone.background} borderColor={tone.background}>
          <div style={{ display: 'flex', gap: 9, alignItems: 'flex-start' }}>
            {card.emoji !== null ? <span style={{ fontSize: 18, lineHeight: '22px', flex: 'none' }}>{card.emoji}</span> : null}
            <div style={{ minWidth: 0 }}>
              <CardTitle text={card.title} color={tone.color} />
              <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                {card.lines.map((line, index) => (
                  <div key={`${line}-${index}`} style={{ fontSize: 12, color: TEXT_PRIMARY, whiteSpace: 'pre-wrap' }}>
                    {line}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </CardShell>
      );
    }

    case 'feedback':
      return (
        <CardShell background={ACCENT_SOFT_BG} borderColor={ACCENT_SOFT_BG}>
          <div style={{ display: 'flex', gap: 12, alignItems: 'center', minHeight: 40 }}>
            {card.emoji !== null ? (
              <span style={{ fontSize: 30, lineHeight: '34px', flex: 'none' }}>{card.emoji}</span>
            ) : card.animation !== null ? (
              <FeedbackAnimationView name={card.animation} />
            ) : null}
            <span style={{ fontSize: 12, color: TEXT_PRIMARY }}>{card.caption}</span>
          </div>
        </CardShell>
      );

    case 'list':
      return (
        <CardShell>
          <CardTitle text={card.title} />
          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            {card.rows.map((row, index) => (
              <div
                key={`${row.title}-${index}`}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 7,
                  minWidth: 0,
                  padding: '6px 7px',
                  border: `1px solid ${row.selected === true ? ACCENT : BORDER_SUBTLE}`,
                  background: row.selected === true ? ACCENT_SOFT_BG : 'transparent',
                  borderRadius: 6,
                }}
              >
                {row.selected === true ? (
                  <CheckCircleFilled style={{ color: ACCENT, fontSize: 13, flex: '0 0 18px' }} aria-label="已选中" />
                ) : (
                  <span style={{ flex: '0 0 18px', color: TEXT_SECONDARY, fontSize: 10, textAlign: 'center' }}>{index + 1}</span>
                )}
                <span style={{ flex: '1 1 0%', minWidth: 0, overflowWrap: 'anywhere' }}>
                  <span style={{ display: 'block', color: TEXT_PRIMARY, fontSize: 12 }}>{row.title}</span>
                  {row.subtitle !== null ? (
                    <span style={{ display: 'block', color: TEXT_SECONDARY, fontSize: 10, marginTop: 1 }}>{row.subtitle}</span>
                  ) : null}
                </span>
                {row.trailing !== null ? (
                  <span style={{ flex: '0 1 auto', minWidth: 0, maxWidth: '45%', color: ACCENT, fontSize: 11, textAlign: 'right', overflowWrap: 'anywhere', wordBreak: 'break-word' }}>{row.trailing}</span>
                ) : null}
              </div>
            ))}
          </div>
        </CardShell>
      );

    case 'score':
      return (
        <CardShell>
          <div style={{ textAlign: 'center' }}>
            <CardTitle text={card.title} />
            <div style={{ color: TEXT_SECONDARY, fontSize: 10, marginBottom: 8 }}>{card.status}</div>
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto minmax(0, 1fr)', alignItems: 'center', gap: 12 }}>
              <span style={{ color: TEXT_PRIMARY, fontSize: 12, textAlign: 'right' }}>{card.home.name}</span>
              <strong style={{ color: ACCENT, fontSize: 24, lineHeight: 1, whiteSpace: 'nowrap' }}>
                {card.home.score} <span style={{ color: TEXT_SECONDARY, fontWeight: 400 }}>:</span> {card.away.score}
              </strong>
              <span style={{ color: TEXT_PRIMARY, fontSize: 12, textAlign: 'left' }}>{card.away.name}</span>
            </div>
            {card.note !== null ? <div style={{ color: TEXT_SECONDARY, fontSize: 10, marginTop: 8 }}>{card.note}</div> : null}
          </div>
        </CardShell>
      );

    case 'weather': {
      const extras = [
        card.high !== null || card.low !== null ? `高 ${card.high ?? '-'}${card.unit} / 低 ${card.low ?? '-'}${card.unit}` : null,
        card.humidity !== null ? `湿度 ${card.humidity}` : null,
        card.wind,
      ].filter((value): value is string => value !== null);
      return (
        <CardShell>
          <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
            <span style={{ fontSize: 30, lineHeight: '34px', flex: 'none' }}>{WEATHER_EMOJI[card.condition]}</span>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 11, color: TEXT_SECONDARY }}>{card.city}</div>
              <div style={{ fontSize: 18, fontWeight: 600, color: TEXT_PRIMARY }}>
                {card.temp}
                {card.unit}
                <span style={{ fontSize: 12, fontWeight: 400, color: TEXT_SECONDARY, marginInlineStart: 7 }}>{card.desc}</span>
              </div>
              {extras.length > 0 ? <div style={{ fontSize: 10, color: TEXT_SECONDARY }}>{extras.join(' · ')}</div> : null}
            </div>
          </div>
        </CardShell>
      );
    }

    case 'map':
      return (
        <CardShell wide>
          <MapCardView card={card} />
        </CardShell>
      );
  }
}
