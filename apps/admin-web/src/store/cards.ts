/** Browser-side mirror of the strict show_card v2 contract. */
import type { CardSpecLike } from '@cpmo/protocol';

export const CARD_TYPES = ['text', 'feedback', 'list', 'score', 'weather', 'map'] as const;
const TONES = ['neutral', 'info', 'success', 'warning', 'danger', 'brand'] as const;
const ANIMATIONS = ['pulse', 'wave', 'spinner', 'success', 'thinking'] as const;
const CONDITIONS = ['sunny', 'clear', 'cloudy', 'overcast', 'rain', 'showers', 'thunder', 'snow', 'fog', 'wind'] as const;
const PROVIDERS = ['amap', 'osm'] as const;
const ROUTE_MODES = ['driving', 'walking', 'transit', 'cycling'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function inEnum(value: unknown, values: readonly string[]): boolean {
  return typeof value === 'string' && values.includes(value);
}

function nullableString(value: unknown): boolean {
  return value === null || typeof value === 'string';
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function validCoordinate(value: unknown): boolean {
  if (!isRecord(value) || !exactKeys(value, ['latitude', 'longitude'])) return false;
  return (
    finiteNumber(value.latitude) &&
    value.latitude >= -90 &&
    value.latitude <= 90 &&
    finiteNumber(value.longitude) &&
    value.longitude >= -180 &&
    value.longitude <= 180
  );
}

function validText(card: Record<string, unknown>): boolean {
  return (
    exactKeys(card, ['type', 'title', 'lines', 'emoji', 'tone']) &&
    typeof card.title === 'string' &&
    Array.isArray(card.lines) &&
    card.lines.length > 0 &&
    card.lines.every((line) => typeof line === 'string') &&
    nullableString(card.emoji) &&
    (card.tone === null || inEnum(card.tone, TONES))
  );
}

function validFeedback(card: Record<string, unknown>): boolean {
  if (!exactKeys(card, ['type', 'caption', 'emoji', 'animation']) || typeof card.caption !== 'string') return false;
  if (!nullableString(card.emoji) || (card.animation !== null && !inEnum(card.animation, ANIMATIONS))) return false;
  return (card.emoji === null) !== (card.animation === null);
}

function validList(card: Record<string, unknown>): boolean {
  if (!exactKeys(card, ['type', 'title', 'rows']) || typeof card.title !== 'string') return false;
  return (
    Array.isArray(card.rows) &&
    card.rows.length > 0 &&
    card.rows.every(
      (row) =>
        isRecord(row) &&
        exactKeys(row, ['title', 'subtitle', 'trailing', 'selected']) &&
        typeof row.title === 'string' &&
        nullableString(row.subtitle) &&
        nullableString(row.trailing) &&
        (row.selected === null || typeof row.selected === 'boolean'),
    )
  );
}

function validTeam(value: unknown): boolean {
  return isRecord(value) && exactKeys(value, ['name', 'score']) && typeof value.name === 'string' && finiteNumber(value.score);
}

function validScore(card: Record<string, unknown>): boolean {
  return (
    exactKeys(card, ['type', 'title', 'status', 'home', 'away', 'note']) &&
    typeof card.title === 'string' &&
    typeof card.status === 'string' &&
    validTeam(card.home) &&
    validTeam(card.away) &&
    nullableString(card.note)
  );
}

function validWeather(card: Record<string, unknown>): boolean {
  return (
    exactKeys(card, ['type', 'city', 'condition', 'desc', 'temp', 'unit', 'humidity', 'wind', 'high', 'low']) &&
    typeof card.city === 'string' &&
    inEnum(card.condition, CONDITIONS) &&
    typeof card.desc === 'string' &&
    finiteNumber(card.temp) &&
    Number.isInteger(card.temp) &&
    typeof card.unit === 'string' &&
    nullableString(card.humidity) &&
    nullableString(card.wind) &&
    (card.high === null || (finiteNumber(card.high) && Number.isInteger(card.high))) &&
    (card.low === null || (finiteNumber(card.low) && Number.isInteger(card.low)))
  );
}

function validMarker(value: unknown): boolean {
  if (!isRecord(value) || !exactKeys(value, ['id', 'name', 'address', 'latitude', 'longitude', 'distanceMeters'])) return false;
  return (
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    nullableString(value.address) &&
    finiteNumber(value.latitude) &&
    value.latitude >= -90 &&
    value.latitude <= 90 &&
    finiteNumber(value.longitude) &&
    value.longitude >= -180 &&
    value.longitude <= 180 &&
    (value.distanceMeters === null || finiteNumber(value.distanceMeters))
  );
}

function validRoute(value: unknown): boolean {
  if (!isRecord(value) || !exactKeys(value, ['mode', 'distanceMeters', 'durationSeconds', 'path'])) return false;
  return (
    inEnum(value.mode, ROUTE_MODES) &&
    finiteNumber(value.distanceMeters) &&
    finiteNumber(value.durationSeconds) &&
    Array.isArray(value.path) &&
    value.path.length > 0 &&
    value.path.every(validCoordinate)
  );
}

function validMap(card: Record<string, unknown>): boolean {
  return (
    exactKeys(card, ['type', 'title', 'provider', 'markers', 'routes', 'note']) &&
    typeof card.title === 'string' &&
    inEnum(card.provider, PROVIDERS) &&
    Array.isArray(card.markers) &&
    card.markers.length > 0 &&
    card.markers.every(validMarker) &&
    (card.routes === null || (Array.isArray(card.routes) && card.routes.every(validRoute))) &&
    nullableString(card.note)
  );
}

export function normalizeCard(raw: unknown): CardSpecLike | null {
  if (!isRecord(raw) || typeof raw.type !== 'string') return null;
  let valid = false;
  switch (raw.type) {
    case 'text':
      valid = validText(raw);
      break;
    case 'feedback':
      valid = validFeedback(raw);
      break;
    case 'list':
      valid = validList(raw);
      break;
    case 'score':
      valid = validScore(raw);
      break;
    case 'weather':
      valid = validWeather(raw);
      break;
    case 'map':
      valid = validMap(raw);
      break;
  }
  return valid ? (raw as unknown as CardSpecLike) : null;
}
