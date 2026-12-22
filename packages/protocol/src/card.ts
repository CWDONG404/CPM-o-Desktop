/**
 * show_card v2 contract.
 *
 * The model-facing function uses one `show_card` tool with six card variants.
 * Optional values remain required properties and use null, matching OpenAI
 * strict function-calling requirements and the supplied v2 schema.
 */
import { z } from 'zod';

export const CARD_TONES = ['neutral', 'info', 'success', 'warning', 'danger', 'brand'] as const;
export type CardTone = (typeof CARD_TONES)[number];

export const FEEDBACK_ANIMATIONS = ['pulse', 'wave', 'spinner', 'success', 'thinking'] as const;
export type FeedbackAnimation = (typeof FEEDBACK_ANIMATIONS)[number];

export const WEATHER_CONDITIONS = [
  'sunny',
  'clear',
  'cloudy',
  'overcast',
  'rain',
  'showers',
  'thunder',
  'snow',
  'fog',
  'wind',
] as const;
export type WeatherCondition = (typeof WEATHER_CONDITIONS)[number];

export const MAP_PROVIDERS = ['amap', 'osm'] as const;
export type MapProvider = (typeof MAP_PROVIDERS)[number];

export const MAP_ROUTE_MODES = ['driving', 'walking', 'transit', 'cycling'] as const;
export type MapRouteMode = (typeof MAP_ROUTE_MODES)[number];

export interface TextCard {
  type: 'text';
  title: string;
  lines: string[];
  emoji: string | null;
  tone: CardTone | null;
}

export interface FeedbackCard {
  type: 'feedback';
  caption: string;
  emoji: string | null;
  animation: FeedbackAnimation | null;
}

export interface ListCardRow {
  title: string;
  subtitle: string | null;
  trailing: string | null;
  selected: boolean | null;
}

export interface ListCard {
  type: 'list';
  title: string;
  rows: ListCardRow[];
}

export interface ScoreCardTeam {
  name: string;
  score: number;
}

export interface ScoreCard {
  type: 'score';
  title: string;
  status: string;
  home: ScoreCardTeam;
  away: ScoreCardTeam;
  note: string | null;
}

export interface WeatherCard {
  type: 'weather';
  city: string;
  condition: WeatherCondition;
  desc: string;
  temp: number;
  unit: string;
  humidity: string | null;
  wind: string | null;
  high: number | null;
  low: number | null;
}

export interface MapCoordinate {
  latitude: number;
  longitude: number;
}

export interface MapMarker extends MapCoordinate {
  id: string;
  name: string;
  address: string | null;
  distanceMeters: number | null;
}

export interface MapRoute {
  mode: MapRouteMode;
  distanceMeters: number;
  durationSeconds: number;
  path: MapCoordinate[];
}

export interface MapCard {
  type: 'map';
  title: string;
  provider: MapProvider;
  markers: MapMarker[];
  routes: MapRoute[] | null;
  note: string | null;
}

export type CardSpec = TextCard | FeedbackCard | ListCard | ScoreCard | WeatherCard | MapCard;
export const CARD_TYPES: CardSpec['type'][] = ['text', 'feedback', 'list', 'score', 'weather', 'map'];

const toneSchema = z.enum(CARD_TONES).nullable();
const coordinateSchema = z
  .object({
    latitude: z.number().finite().min(-90).max(90),
    longitude: z.number().finite().min(-180).max(180),
  })
  .strict();

const textCardSchema = z
  .object({
    type: z.literal('text'),
    title: z.string(),
    lines: z.array(z.string()).min(1),
    emoji: z.string().nullable(),
    tone: toneSchema,
  })
  .strict();

const feedbackCardSchema = z
  .object({
    type: z.literal('feedback'),
    caption: z.string(),
    emoji: z.string().nullable(),
    animation: z.enum(FEEDBACK_ANIMATIONS).nullable(),
  })
  .strict()
  .refine((card) => (card.emoji === null) !== (card.animation === null), {
    message: 'feedback requires exactly one of emoji or animation',
  });

const listCardSchema = z
  .object({
    type: z.literal('list'),
    title: z.string(),
    rows: z
      .array(
        z
          .object({
            title: z.string(),
            subtitle: z.string().nullable(),
            trailing: z.string().nullable(),
            selected: z.boolean().nullable(),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

const scoreTeamSchema = z
  .object({
    name: z.string(),
    score: z.number().finite(),
  })
  .strict();

const scoreCardSchema = z
  .object({
    type: z.literal('score'),
    title: z.string(),
    status: z.string(),
    home: scoreTeamSchema,
    away: scoreTeamSchema,
    note: z.string().nullable(),
  })
  .strict();

const weatherCardSchema = z
  .object({
    type: z.literal('weather'),
    city: z.string(),
    condition: z.enum(WEATHER_CONDITIONS),
    desc: z.string(),
    temp: z.number().int(),
    unit: z.string(),
    humidity: z.string().nullable(),
    wind: z.string().nullable(),
    high: z.number().int().nullable(),
    low: z.number().int().nullable(),
  })
  .strict();

const markerSchema = coordinateSchema.extend({
  id: z.string(),
  name: z.string(),
  address: z.string().nullable(),
  distanceMeters: z.number().finite().nullable(),
});

const routeSchema = z
  .object({
    mode: z.enum(MAP_ROUTE_MODES),
    distanceMeters: z.number().finite(),
    durationSeconds: z.number().finite(),
    path: z.array(coordinateSchema).min(1),
  })
  .strict();

const mapCardSchema = z
  .object({
    type: z.literal('map'),
    title: z.string(),
    provider: z.enum(MAP_PROVIDERS),
    markers: z.array(markerSchema).min(1),
    routes: z.array(routeSchema).nullable(),
    note: z.string().nullable(),
  })
  .strict();

export const safeCardSchema: z.ZodType<CardSpec> = z.union([
  textCardSchema,
  feedbackCardSchema,
  listCardSchema,
  scoreCardSchema,
  weatherCardSchema,
  mapCardSchema,
]);

export function coerceCard(raw: unknown): CardSpec | null {
  const parsed = safeCardSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/**
 * `show_card` 顶层入参：两条互斥通路，恰好一条生效。
 *
 * - `{ kind: 'card' }`：模型自产六型卡片（原有唯一形态，行为一字不动）。
 * - `{ kind: 'block' }`：展示后台已备好的内容卡片——`toolCallId` 填的是**产出该块的
 *   delegate_task 那次调用的 tool_call_id**（不是本次 show_card 自己的 id）；
 *   CPM-o Desktop 据此 `listByToolCall` 反查库里已存的块并展示，正文不进模型参数。
 *
 * 顶层字段与六型 `card` union 相互独立：card 的 schema 完全不动，只在其外并列
 * 一个可空的 `tool_call_id`（照 feedback 卡「emoji/animation 恰好一个非 null」的
 * 互斥写法），strict / additionalProperties:false 均无需破坏。
 */
export type ShowCardArguments = { kind: 'card'; card: CardSpec } | { kind: 'block'; toolCallId: string };

/** Strict top-level arguments for the model-facing `show_card` function. */
export function coerceShowCardArguments(raw: unknown): ShowCardArguments | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  // 只允许 card / tool_call_id 两个键，多余键一律拒绝（等价 additionalProperties:false）。
  for (const key of Object.keys(record)) {
    if (key !== 'card' && key !== 'tool_call_id') return null;
  }
  const rawRef = record.tool_call_id;
  const hasCard = record.card !== undefined && record.card !== null;
  const hasRef = typeof rawRef === 'string' && rawRef.trim() !== '';
  // 恰好一条通路生效：既非「只给 card」也非「只给 tool_call_id」时拒绝（两者都给/都空都算非法）。
  if (hasCard === hasRef) return null;
  if (hasRef) return { kind: 'block', toolCallId: (rawRef as string).trim() };
  const card = coerceCard(record.card);
  return card === null ? null : { kind: 'card', card };
}

export type CardSpecLike = CardSpec;
