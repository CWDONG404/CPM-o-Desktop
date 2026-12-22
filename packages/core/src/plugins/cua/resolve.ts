/**
 * 目标定位（移植自 freefall `live/resolve.py`）：把「用户/模型说的目标」落到截图上的一个点。
 * 顺序，从便宜到贵：
 *   1. 无障碍树模糊匹配（前台元素，零模型成本，几毫秒）；
 *   2. 视觉 grounding 模型（OpenAI 兼容 /chat/completions 带图，一次 `click X Y` 回答）+ 两段放大：
 *      粗定位 → 裁 28% 窗口放大到长边 1024 再定位 → 映射回全图（裁切失败或没命中就保留粗定位）。
 * 还提供 `check(question)`：对当前截图回答 yes/no（确认操作结果，不靠猜）。
 * 坐标约定：`x, y` 是截图像素（与行命令一致）；`gx, gy` 是全局桌面点（覆盖层、辅助进程鼠标动作用）。
 */
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import type { CuaHelperElement, CuaScreenshot } from './types';
import { parseLine, POINTER_VERBS } from './commands';
import { GRID, NORM1000, gridToPx, modelCoordinateSpace } from './draw';

export interface VisionContext {
  screenshot?: CuaScreenshot | undefined;
  elements?: CuaHelperElement[] | undefined;
}

export interface Found {
  /** 截图像素坐标（中心）。 */
  x: number;
  y: number;
  /** 全局桌面点坐标（中心）。 */
  gx: number;
  gy: number;
  label: string;
  /** 'ax' | 'grounder:<model>' */
  via: string;
  score: number;
  role: string;
  /** 全局点坐标系里的框 [x, y, w, h]（AX 命中才有），给覆盖层圈选用。 */
  frame?: [number, number, number, number];
}

export interface VisionLlmConfig {
  endpoint: string;
  model: string;
  apiKey: string;
  extraBody?: Record<string, unknown>;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** 视觉定位两段放大（缺省开）。 */
  zoom?: boolean;
}

function chatUrl(endpoint: string): string {
  const base = endpoint.trim().replace(/\/+$/, '');
  return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
}

export function pxToGlobal(shot: CuaScreenshot, x: number, y: number): [number, number] {
  return [shot.originX + x * shot.scale, shot.originY + y * shot.scale];
}

export function globalToPx(shot: CuaScreenshot, gx: number, gy: number): [number, number] {
  return [(gx - shot.originX) / shot.scale, (gy - shot.originY) / shot.scale];
}

// ────────────────────────────────── AX 模糊匹配 ──────────────────────────────────

const TEXT_ROLES = new Set(['AXTextField', 'AXTextArea', 'AXSearchField', 'AXComboBox']);
const BUTTON_ROLES = new Set(['AXButton', 'AXMenuButton', 'AXPopUpButton', 'AXLink', 'AXCheckBox', 'AXRadioButton', 'AXTab', 'AXMenuItem']);
const ROLE_WORDS: Record<string, Set<string>> = {
  field: TEXT_ROLES,
  box: TEXT_ROLES,
  input: TEXT_ROLES,
  textbox: TEXT_ROLES,
  searchbox: TEXT_ROLES,
  bar: TEXT_ROLES,
  button: BUTTON_ROLES,
  link: new Set(['AXLink']),
  checkbox: new Set(['AXCheckBox']),
  tab: new Set(['AXTab', 'AXRadioButton']),
  menu: new Set(['AXMenuItem', 'AXMenuButton', 'AXPopUpButton', 'AXMenuBarItem']),
  输入框: TEXT_ROLES,
  输入栏: TEXT_ROLES,
  搜索框: TEXT_ROLES,
  搜索栏: TEXT_ROLES,
  文本框: TEXT_ROLES,
  搜索输入框: TEXT_ROLES,
  按钮: BUTTON_ROLES,
  链接: new Set(['AXLink']),
  复选框: new Set(['AXCheckBox']),
  标签页: new Set(['AXTab', 'AXRadioButton']),
  菜单: new Set(['AXMenuItem', 'AXMenuButton', 'AXPopUpButton', 'AXMenuBarItem']),
};
const ORDINALS: Record<string, number> = {
  first: 1, '1st': 1, second: 2, '2nd': 2, third: 3, '3rd': 3, fourth: 4, '4th': 4, fifth: 5, '5th': 5,
  sixth: 6, '6th': 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10, last: -1,
  第一: 1, 第二: 2, 第三: 3, 第四: 4, 第五: 5, 最后: -1,
};
const STOP = new Set([
  'the', 'a', 'an', 'on', 'in', 'of', 'to', 'at', 'for', 'please', 'that', 'this', 'it', 'one', 'item', 'element',
  'named', 'called', 'labeled', 'with', 'list', 'page', 'screen', 'window', 'click', 'open', 'press', 'tap',
  '的', '了', '一个', '那个', '这个', '上', '里', '中', '按钮', '请', '点击',
]);
const INTERACTIVE = new Set([
  ...TEXT_ROLES, ...BUTTON_ROLES, 'AXCell', 'AXRow', 'AXMenuBarItem', 'AXDisclosureTriangle', 'AXImage', 'AXStaticText',
]);

export function words(text: string): string[] {
  const out: string[] = [];
  for (const w of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    out.push(w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);
  }
  return out;
}

interface Candidate {
  id: string;
  role: string;
  title: string;
  value: string;
  /** 截图像素坐标系里的框。 */
  px: { x: number; y: number; w: number; h: number };
  /** 全局点坐标系里的框。 */
  frame: [number, number, number, number];
}

function candidateText(c: Pick<Candidate, 'title' | 'value' | 'id'>): string {
  return [c.title, c.value, c.id].filter((part) => part !== '').join(' ');
}

export function describeCandidate(c: Pick<Candidate, 'role' | 'title' | 'value'>): string {
  const role = c.role.startsWith('AX') ? c.role.slice(2).toLowerCase() : c.role.toLowerCase() || 'element';
  const name = c.title !== '' ? c.title : c.value;
  return name !== '' ? `${role} "${name.slice(0, 60)}"` : role;
}

function hasCjk(text: string): boolean {
  return /[㐀-鿿]/.test(text);
}

/** 单个候选的得分：词命中比例 + 角色加权；静态文本与非交互元素降权。 */
export function scoreCandidate(targetWords: string[], roles: Set<string> | null, targetRaw: string, c: Pick<Candidate, 'role' | 'title' | 'value' | 'id' | 'px'>): number {
  const text = candidateText({ title: c.title, value: c.value, id: c.id });
  let s: number;
  if (targetWords.length === 0) {
    if (hasCjk(targetRaw.trim())) {
      const needle = targetRaw.replace(/\s+/g, '').toLowerCase();
      const hay = text.replace(/\s+/g, '').toLowerCase();
      s = needle !== '' && hay.includes(needle) ? 1 : 0;
      if (s === 0 && roles !== null) s = 0.6;
    } else {
      s = roles !== null ? 0.6 : 0;
    }
  } else {
    const cw = new Set(words(text));
    const hay = text.replace(/\s+/g, '').toLowerCase();
    let hit = 0;
    for (const w of targetWords) {
      if (hasCjk(w)) {
        if (hay.includes(w)) hit += 1;
      } else if (cw.has(w) || [...cw].some((x) => x.length > 2 && (x.startsWith(w) || w.startsWith(x)))) {
        hit += 1;
      }
    }
    s = hit / targetWords.length;
  }
  if (roles !== null) s = roles.has(c.role) ? s + 0.3 : s * 0.5;
  if (c.role === 'AXStaticText') s *= 0.8;
  else if (!INTERACTIVE.has(c.role)) s *= 0.6;
  if (c.px.w <= 0 || c.px.h <= 0) s = 0;
  return Math.min(s, 1);
}

export interface AxMatch {
  candidate: Candidate;
  score: number;
}

/** 无障碍候选里给描述挑最合适的一个（支持序数词「第二个」）。 */
export function matchAx(target: string, candidates: Candidate[], threshold = 0.5): AxMatch | null {
  const toks = [...words(target)];
  // 中文片段：按空白与常见分隔切；「发送按钮」这类，把末尾的角色词（按钮 / 输入框…）剥出来当角色
  const rawCjk = target.split(/[\s,，、]+/).map((t) => t.trim()).filter((t) => t !== '' && hasCjk(t));
  let roles: Set<string> | null = null;
  const cjkContent: string[] = [];
  const cjkRoleKeys = Object.keys(ROLE_WORDS).filter((k) => hasCjk(k)).sort((a, b) => b.length - a.length);
  const cjkOrdinalKeys = Object.keys(ORDINALS).filter((k) => hasCjk(k)).sort((a, b) => b.length - a.length);
  let ordinalFromCjk: number | undefined;
  for (let piece of rawCjk) {
    for (const key of cjkOrdinalKeys) {
      if (piece.startsWith(key)) {
        ordinalFromCjk ??= ORDINALS[key];
        piece = piece.slice(key.length);
        break;
      }
    }
    for (const key of cjkRoleKeys) {
      if (piece.endsWith(key)) {
        const r = ROLE_WORDS[key];
        if (r !== undefined) {
          roles ??= new Set();
          for (const x of r) roles.add(x);
        }
        piece = piece.slice(0, -key.length);
        break;
      }
    }
    piece = piece.replace(/^的+/, '').replace(/的+$/, '');
    if (piece !== '' && !STOP.has(piece)) cjkContent.push(piece);
  }
  const ordinalFromTok = toks.map((t) => ORDINALS[t]).find((v) => v !== undefined);
  const ordinal = ordinalFromCjk ?? ordinalFromTok;
  for (const t of toks) {
    const r = ROLE_WORDS[t];
    if (r !== undefined) {
      roles ??= new Set();
      for (const x of r) roles.add(x);
    }
  }
  const content = [
    ...toks.filter((t) => !STOP.has(t) && ORDINALS[t] === undefined && ROLE_WORDS[t] === undefined),
    ...cjkContent,
  ];
  const scored: AxMatch[] = [];
  for (const c of candidates) {
    const s = scoreCandidate(content, roles, target, c);
    if (s > 0) scored.push({ candidate: c, score: s });
  }
  if (scored.length === 0) return null;
  const best = Math.max(...scored.map((item) => item.score));
  if (best < threshold) return null;
  if (ordinal === undefined) {
    scored.sort((a, b) => b.score - a.score || b.candidate.px.y - a.candidate.px.y);
    return scored[0] ?? null;
  }
  // 序数：在够好的命中里取最常见角色（结果行 vs 也写着「结果」的标题），再按阅读顺序数
  const group = scored.filter((item) => item.score >= best - 0.15);
  const counts = new Map<string, number>();
  for (const item of group) counts.set(item.candidate.role, (counts.get(item.candidate.role) ?? 0) + 1);
  let role = '';
  let roleCount = -1;
  for (const [r, count] of counts) {
    const better = count > roleCount || (count === roleCount && INTERACTIVE.has(r) && r !== 'AXStaticText');
    if (better) {
      role = r;
      roleCount = count;
    }
  }
  const rows = group
    .filter((item) => item.candidate.role === role)
    .map((item) => item.candidate)
    .sort((a, b) => Math.round(a.px.y / 8) - Math.round(b.px.y / 8) || a.px.x - b.px.x);
  if (rows.length === 0) return null;
  const index = ordinal === -1 ? rows.length - 1 : ordinal - 1;
  const chosen = rows[index];
  if (chosen === undefined) return null;
  return { candidate: chosen, score: best };
}

function toCandidates(elements: CuaHelperElement[], shot: CuaScreenshot): Candidate[] {
  const out: Candidate[] = [];
  for (const el of elements) {
    const frame = el.frame;
    if (frame === undefined || frame.length < 4) continue;
    const gx = frame[0]!;
    const gy = frame[1]!;
    const gw = frame[2]!;
    const gh = frame[3]!;
    const px = {
      x: (gx - shot.originX) / shot.scale,
      y: (gy - shot.originY) / shot.scale,
      w: gw / shot.scale,
      h: gh / shot.scale,
    };
    out.push({
      id: el.id,
      role: el.role,
      title: (el.title ?? '').trim(),
      value: (el.value ?? '').trim(),
      px,
      frame: [gx, gy, gw, gh],
    });
  }
  return out;
}

function foundFromCandidate(c: Candidate, score: number, t0: number): Found {
  void t0;
  const gx = c.frame[0] + c.frame[2] / 2;
  const gy = c.frame[1] + c.frame[3] / 2;
  return {
    x: c.px.x + c.px.w / 2,
    y: c.px.y + c.px.h / 2,
    gx,
    gy,
    label: describeCandidate(c),
    via: 'ax',
    score,
    role: c.role,
    frame: c.frame,
  };
}

// ────────────────────────────────── 视觉 grounding ──────────────────────────────────

const GROUNDER_SYSTEM = 'You are a GUI grounding model. Output one command line only.';
const GROUNDER_REPLY = (units: string): string =>
  `Reply with exactly one line \`click X Y\` ${units}, or \`say "not found"\` if it is not visible.`;
const GROUNDER_TARGET = 'Click the center of: ';

const ZOOM_BOX_FRAC = 0.28;
const ZOOM_MIN_PX = 180;
const ZOOM_TARGET_EDGE = 1024;
const ZOOM_JPEG_QUALITY = 90;
const CACHE_TTL_MS = 2_000;
const CACHE_LIMIT = 32;

interface ImageFrame {
  base64: string;
  mime: string;
  width: number;
  height: number;
}

interface ChatMessage {
  role: 'system' | 'user';
  content: string | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>;
}

interface ChatResponse {
  choices?: Array<{ message?: { content?: string | Array<{ type?: string; text?: string }> | null } }>;
  error?: { message?: string };
}

function responseText(data: ChatResponse): string {
  const content = data.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => (typeof part.text === 'string' ? part.text : '')).join('');
  return '';
}

/** 从模型回复里切出第一行 `click X Y`（0-1000 网格或截图像素），返回截图像素坐标。 */
export function parseGrounderReply(text: string, width: number, height: number, grid: boolean): { x: number; y: number } | null {
  for (const line of text.split(/\r?\n/)) {
    const parsed = grid ? parseLine(line, GRID + 1, GRID + 1) : parseLine(line, width, height);
    if (!parsed.ok) continue;
    const { verb, args } = parsed.command;
    if (!POINTER_VERBS.has(verb)) continue;
    if (typeof args.x !== 'number' || typeof args.y !== 'number') continue;
    if (grid) return { x: gridToPx(args.x, width), y: gridToPx(args.y, height) };
    return { x: args.x, y: args.y };
  }
  return null;
}

/** 在截图上裁一块以 (cx, cy) 为中心的区域并放大（只放大不缩小），坐标声明仍是裁块原尺寸。 */
async function cropZoom(shot: CuaScreenshot, cx: number, cy: number): Promise<{ frame: ImageFrame; ox: number; oy: number } | null> {
  const fw = shot.width;
  const fh = shot.height;
  const bw = Math.max(ZOOM_MIN_PX, Math.floor(fw * ZOOM_BOX_FRAC));
  const bh = Math.max(ZOOM_MIN_PX, Math.floor(fh * ZOOM_BOX_FRAC));
  if (bw >= fw && bh >= fh) return null;
  const ox = Math.max(0, Math.min(fw - bw, Math.round(cx - bw / 2)));
  const oy = Math.max(0, Math.min(fh - bh, Math.round(cy - bh / 2)));
  try {
    const input = Buffer.from(shot.base64, 'base64');
    const meta = await sharp(input).metadata();
    const iw = meta.width ?? fw;
    const ih = meta.height ?? fh;
    const sx = iw / fw;
    const sy = ih / fh;
    const left = Math.max(0, Math.floor(ox * sx));
    const top = Math.max(0, Math.floor(oy * sy));
    const width = Math.max(1, Math.min(iw - left, Math.round(bw * sx)));
    const height = Math.max(1, Math.min(ih - top, Math.round(bh * sy)));
    let pipeline = sharp(input).extract({ left, top, width, height });
    const scale = ZOOM_TARGET_EDGE / Math.max(width, height);
    if (scale > 1) {
      pipeline = pipeline.resize(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)), { fit: 'fill' });
    }
    const jpeg = await pipeline.jpeg({ quality: ZOOM_JPEG_QUALITY }).toBuffer();
    return {
      frame: { base64: jpeg.toString('base64'), mime: 'image/jpeg', width: bw, height: bh },
      ox,
      oy,
    };
  } catch {
    return null;
  }
}

export class Grounder {
  readonly name: string;
  readonly grid: boolean;
  private readonly config: VisionLlmConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly cache = new Map<string, { at: number; point: { x: number; y: number } }>();
  calls = 0;

  constructor(config: VisionLlmConfig) {
    this.config = config;
    this.name = `grounder:${config.model}`;
    this.grid = modelCoordinateSpace(config.model) === NORM1000;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  private isDeepSeek(): boolean {
    return this.config.model.toLowerCase().includes('deepseek');
  }

  async locate(target: string, shot: CuaScreenshot): Promise<{ x: number; y: number } | null> {
    const key = this.cacheKey(target, shot);
    const now = Date.now();
    for (const [k, v] of this.cache) {
      if (now - v.at > CACHE_TTL_MS) this.cache.delete(k);
      else break;
    }
    const hit = this.cache.get(key);
    if (hit !== undefined) return hit.point;
    const coarse = await this.locateOnce(target, { base64: shot.base64, mime: shot.mime, width: shot.width, height: shot.height });
    let point = coarse;
    if (coarse !== null && this.config.zoom !== false) {
      const zoomed = await this.refine(target, shot, coarse);
      if (zoomed !== null) point = zoomed;
    }
    if (point !== null) {
      if (this.cache.size >= CACHE_LIMIT) {
        const oldest = this.cache.keys().next().value;
        if (oldest !== undefined) this.cache.delete(oldest);
      }
      this.cache.set(key, { at: Date.now(), point });
    }
    return point;
  }

  invalidate(): void {
    this.cache.clear();
  }

  private cacheKey(target: string, shot: CuaScreenshot): string {
    const hash = createHash('sha256').update(shot.base64).digest('hex').slice(0, 16);
    return `${target}|${shot.width}x${shot.height}|${shot.originX},${shot.originY},${shot.scale}|${hash}`;
  }

  private async refine(target: string, shot: CuaScreenshot, coarse: { x: number; y: number }): Promise<{ x: number; y: number } | null> {
    const crop = await cropZoom(shot, coarse.x, coarse.y);
    if (crop === null) return null;
    const pt = await this.locateOnce(target, crop.frame);
    if (pt === null) return null;
    return {
      x: Math.max(0, Math.min(shot.width - 1, crop.ox + pt.x)),
      y: Math.max(0, Math.min(shot.height - 1, crop.oy + pt.y)),
    };
  }

  private async locateOnce(target: string, frame: ImageFrame): Promise<{ x: number; y: number } | null> {
    this.calls += 1;
    const grid = this.grid;
    const units = grid
      ? `on a 0-${GRID} grid (0 0 top-left, ${GRID} ${GRID} bottom-right)`
      : `in screenshot pixels (the screenshot is ${frame.width}x${frame.height})`;
    const reply = GROUNDER_REPLY(units);
    const label = GROUNDER_TARGET + target;
    const prompt = this.isDeepSeek() ? `${reply}\n${label}` : `${label}.\n${reply}`;
    const textPart = { type: 'text' as const, text: prompt };
    const imagePart = { type: 'image_url' as const, image_url: { url: `data:${frame.mime};base64,${frame.base64}` } };
    const content = this.isDeepSeek() ? [imagePart, textPart] : [textPart, imagePart];
    const messages: ChatMessage[] = [
      { role: 'system', content: GROUNDER_SYSTEM },
      { role: 'user', content },
    ];
    const replyText = await this.chat(messages, 200);
    if (replyText === null) return null;
    return parseGrounderReply(replyText, frame.width, frame.height, grid);
  }

  /** 视觉问答：对当前截图回答 yes/no。返回 'yes' | 'no' | 'unknown'（解析不出）。 */
  async askYesNo(question: string, shot: CuaScreenshot): Promise<'yes' | 'no' | 'unknown'> {
    const textPart = { type: 'text' as const, text: question };
    const imagePart = { type: 'image_url' as const, image_url: { url: `data:${shot.mime};base64,${shot.base64}` } };
    const content = this.isDeepSeek() ? [imagePart, textPart] : [textPart, imagePart];
    const messages: ChatMessage[] = [
      { role: 'system', content: 'You are a careful screen verifier. Answer the yes/no question about the screenshot with exactly one word: yes or no.' },
      { role: 'user', content },
    ];
    const text = await this.chat(messages, 8);
    if (text === null) return 'unknown';
    const t = text.trim().toLowerCase();
    if (/^yes\b/.test(t) || /^是/.test(t) || t === 'true') return 'yes';
    if (/^no\b/.test(t) || /^否/.test(t) || /^不是/.test(t) || t === 'false') return 'no';
    return 'unknown';
  }

  private async chat(messages: ChatMessage[], maxTokens: number): Promise<string | null> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs ?? 15_000);
    try {
      const body: Record<string, unknown> = {
        model: this.config.model,
        messages,
        temperature: 0,
        max_tokens: maxTokens,
        stream: false,
        ...(this.config.extraBody ?? {}),
      };
      const response = await this.fetchImpl(chatUrl(this.config.endpoint), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.config.apiKey}` },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) return null;
      const text = await response.text();
      try {
        return responseText(JSON.parse(text) as ChatResponse);
      } catch {
        return null;
      }
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
    }
  }
}

// ────────────────────────────────── 解析器 ──────────────────────────────────

export class Resolver {
  stats = { ax: 0, grounder: 0, miss: 0 };
  private readonly grounder: Grounder | undefined;

  constructor(config: VisionLlmConfig) {
    this.grounder = config.apiKey !== '' ? new Grounder(config) : undefined;
  }

  get available(): boolean {
    return this.grounder !== undefined;
  }

  reset(): void {
    this.grounder?.invalidate();
  }

  /** 无障碍模糊匹配优先；没命中再用视觉 grounding 模型。 */
  async find(target: string, screen: VisionContext | undefined): Promise<Found | null> {
    const desc = target.trim();
    const shot = screen?.screenshot;
    if (desc === '' || shot === undefined) {
      this.stats.miss += 1;
      return null;
    }
    const elements = screen?.elements ?? [];
    if (elements.length > 0) {
      const match = matchAx(desc, toCandidates(elements, shot));
      if (match !== null) {
        this.stats.ax += 1;
        return foundFromCandidate(match.candidate, match.score, 0);
      }
    }
    return this.locate(desc, shot);
  }

  /** 只用视觉 grounding 模型定位。 */
  async locate(target: string, shot: CuaScreenshot | undefined): Promise<Found | null> {
    if (this.grounder === undefined || shot === undefined) {
      this.stats.miss += 1;
      return null;
    }
    const pt = await this.grounder.locate(target.trim(), shot);
    if (pt === null) {
      this.stats.miss += 1;
      return null;
    }
    this.stats.grounder += 1;
    const [gx, gy] = pxToGlobal(shot, pt.x, pt.y);
    const size = Math.round(28 / shot.scale);
    return {
      x: pt.x,
      y: pt.y,
      gx,
      gy,
      label: target.trim(),
      via: this.grounder.name,
      score: 0.7,
      role: '',
      frame: [gx - size / 2, gy - size / 2, size, size],
    };
  }

  /** 对当前截图回答 yes/no。 */
  async check(question: string, screen: VisionContext | undefined): Promise<'yes' | 'no' | 'unknown'> {
    if (this.grounder === undefined || screen?.screenshot === undefined) return 'unknown';
    return this.grounder.askYesNo(question, screen.screenshot);
  }
}
