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

}

function CardShell({
  children,
  background,
  borderColor,
}: {
  children: React.ReactNode;
  background?: string;
  borderColor?: string;
}): React.ReactElement {
  return (
    <div
      style={{
        border: `1px solid ${borderColor ?? BORDER_SUBTLE}`,
        borderRadius: RADIUS_BASE,
        background: background ?? BG_CONTAINER,
        marginTop: 6,
      }}
    >
      {children}
    </div>
  );
}

  return (
  );
}

export function CardRenderer({ card: raw }: { card: unknown }): React.ReactElement | null {
  const card = normalizeCard(raw);
  if (card === null) return null;

  switch (card.type) {
      return (
        <CardShell background={tone.background} borderColor={tone.background}>
            <div style={{ minWidth: 0 }}>
              <CardTitle text={card.title} color={tone.color} />
            </div>
          </div>
        </CardShell>
      );

      return (
            ) : null}
          </div>
        </CardShell>
      );

      return (
        <CardShell>
          <CardTitle text={card.title} />
                  display: 'flex',
                  <CheckCircleFilled style={{ color: ACCENT, fontSize: 13, flex: '0 0 18px' }} aria-label="已选中" />
                  <span style={{ flex: '0 0 18px', color: TEXT_SECONDARY, fontSize: 10, textAlign: 'center' }}>{index + 1}</span>
                <span style={{ flex: '1 1 0%', minWidth: 0, overflowWrap: 'anywhere' }}>
                  ) : null}
                  <span style={{ flex: '0 1 auto', minWidth: 0, maxWidth: '45%', color: ACCENT, fontSize: 11, textAlign: 'right', overflowWrap: 'anywhere', wordBreak: 'break-word' }}>{row.trailing}</span>
                ) : null}
              </div>
            ))}
          </div>
        </CardShell>
      );

      return (
        <CardShell>
            </div>
          </div>
        </CardShell>
      );

    case 'weather': {
      return (
        <CardShell>
            <div style={{ minWidth: 0 }}>
              </div>
            </div>
          </div>
        </CardShell>
      );
    }

  }
}
