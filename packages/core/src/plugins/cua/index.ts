 * cua 插件 —— 桌宠「只操作电脑 / 指令操作」模式（语音 / MiniCPM-o 5.5 指令 → 动作规划 → 原生辅助进程执行；不出声，只推动作开始 / 完成的文字）。
 * 两种控制方式（配置 cua.route）：
 * - asr（后台指令模型直接控制）：本机 silero VAD + 流式 zipformer（中途稿）+ SenseVoice（定稿）。说话过程中中途稿稳定就投机调用指令模型，
 * - o5（MiniCPM-o 5.5 控制 / Freefall 模式）：由 interaction-bridge 接线——MiniCPM-o 5.5 实时听 + 看屏幕视频，直接调用 act / find / check / say / draw 工具控制电脑；
 *   本插件为 MiniCPM-o 5.5 的每次工具调用执行定位 / 动作 / 绘制 / 回复，并提供截图帧与提示词 / 工具定义（openLiveSession / captureVideoFrame / planner.ts）。
 *
 * 指令模式使用独立的模型设置（llmEndpoint / llmModel / llmApiKey / llmExtraBody / llmTimeoutMs / llmHedgeMs，默认取 RELEASE_PROFILE.cua），
 * 不与后台任务模型混用。提示词中英文两版（systemPromptZh/En、o5PromptZh/En），按界面语言自动选择；预热可单独开关（prewarmEnabled）。
 * - 模型预热（节流：开口 / 会话开始时最多每 prewarmIntervalSec 一次，max_tokens=1，只为热连接与前缀缓存；prewarmEnabled=false 时一律跳过）。
import { execFile } from 'node:child_process';
import type { CuaAudioSession, CuaAudioSessionOptions, CuaCommandResult, CuaEvent, CuaGateway, CuaOverlayEvent, CuaPermission, CuaPermissionStatus, CuaRoute, CuaStatusView } from '@cpmo/protocol';
import { CUA_ROUTES, CUA_SETTINGS_PANES, RELEASE_PROFILE } from '@cpmo/protocol';
import {
  cuaPromptLanguage,
  DEFAULT_CUA_O5_PROMPT_EN,
  DEFAULT_CUA_O5_PROMPT_ZH,
  DEFAULT_CUA_SYSTEM_PROMPT,
  DEFAULT_CUA_SYSTEM_PROMPT_EN,
  prewarmPlan,
  prewarmPlanner,
  renderUserContent,
  sameScreenText,
  type CuaPlannerConfig,
} from './planner';
import { CuaRunner, type CuaLiveSession } from './runner';
export { CuaRunner, describeStep, describeCommand, NO_CHANGE_NOTE, NO_CHANGE_NOTE_EN } from './runner';
export type { CuaLiveCallOutcome, CuaLiveSession, CuaLiveToolCall, CuaRunOptions, CuaRunnerDeps } from './runner';
export {
  CUA_LIVE_TOOL_NAMES,
  CUA_PLANNER_TOOL_DEFS,
  CUA_PLANNER_TOOL_DEFS_EN,
  CUA_PLANNER_TOOLS,
  CuaPlanStream,
  DEFAULT_CUA_O5_PROMPT_EN,
  DEFAULT_CUA_O5_PROMPT_ZH,
  DEFAULT_CUA_SYSTEM_PROMPT,
  DEFAULT_CUA_SYSTEM_PROMPT_EN,
  SAME_SCREEN_TEXT,
  SAME_SCREEN_TEXT_EN,
  buildPlanMessages,
  cuaPlannerToolDefs,
  cuaPromptLanguage,
  formatScreen,
  prewarmPlan,
  prewarmPlanner,
  renderUserContent,
  sameScreenText,
} from './planner';
export type { CuaPlannerConfig, CuaPromptLanguage, CuaToolCall } from './planner';
export { parseLine, lineVerb } from './commands';
export { parseDrawLine, DrawBudget } from './draw';
export { matchAx, Resolver, Grounder } from './resolve';
/** 指令模式模型 key 兜底环境变量（先 CUA_LLM_API_KEY，再 DEEPSEEK_API_KEY）。 */
/**
 * 设置页两处「推荐哪些模型」的那一句 —— 按发行口径里的清单拼，源码里不写任何模型名。
 *
 * 推荐谁是**逐发行不同的数据**（`RELEASE_PROFILE.cua.recommended`，各发行版由导出 overlay 整份替换），
 * 写死在文案里就等于把某一个发行版的模型名焊进公共代码。清单为空时显式退化成一句通用说明，
 * 而不是渲染出一个空列表或半句话。
 */
function recommendedModelsNote(): string {
  const picks = RELEASE_PROFILE.cua.recommended;
  if (picks.length === 0) return '任何 OpenAI 兼容模型均可。';
  return `推荐 ${picks.map((pick) => `${pick.label}（${pick.model}）`).join('、')}；其他 OpenAI 兼容模型也可。`;
}

  label: '指令操作',
    '桌宠「指令操作」模式：说一句（或键入一句）电脑操作指令，由指令模式模型规划动作（点击 / 输入 / 绘制标注等）并由本机辅助进程执行；' +
    '屏幕上显示伴随光标、圈选、提示与标注，不出声，桌宠只显示动作类别与进度。' +
    '控制方式两种：asr＝后台指令模型直接控制（本机 VAD + ASR，指令模型规划）；o5＝MiniCPM-o 5.5 控制（Freefall 模式，MiniCPM-o 5.5 实时听 + 看屏幕视频，直接调用工具控制电脑）。' +
    '指令模式模型独立设置（不与后台任务模型混用），可单独开关预热，提示词支持中英文两版（按界面语言自动选择）。' +
    '仅 macOS 桌面客户端可用，需要在系统设置里给应用开「辅助功能」与「屏幕录制」权限。',
    prewarmEnabled: z.boolean(),
    systemPromptZh: z.string(),
    systemPromptEn: z.string(),
    o5PromptZh: z.string(),
    o5PromptEn: z.string(),
    // 指令模式的模型独立设置（不与后台任务模型混用），开箱默认跟本棵树的发行口径
    // （@cpmo/protocol 的 release-profile.ts，导出时整份替换）：端点、模型名与推荐清单都在那份数据里，
    // 这里一个具体取值都不写；已配过的用户不受影响（配置文件 > DB > 代码默认）。
    llmEndpoint: RELEASE_PROFILE.cua.endpoint,
    llmModel: RELEASE_PROFILE.cua.model,
    prewarmEnabled: true,
    systemPromptZh: DEFAULT_CUA_SYSTEM_PROMPT,
    systemPromptEn: DEFAULT_CUA_SYSTEM_PROMPT_EN,
    o5PromptZh: DEFAULT_CUA_O5_PROMPT_ZH,
    o5PromptEn: DEFAULT_CUA_O5_PROMPT_EN,
  blankMeansUnset: ['helperPath', 'systemPromptZh', 'systemPromptEn', 'o5PromptZh', 'o5PromptEn'],
      label: '控制方式',
      help:
        'asr＝后台指令模型直接控制（默认）：本机 VAD + 语音识别，把指令交给指令模型用 act / find / check / say / draw 规划，再由本机执行；' +
        'o5＝MiniCPM-o 5.5 控制（Freefall 模式）：由 MiniCPM-o 5.5 实时听 + 看屏幕视频，直接调用 act / find / check / say / draw 工具控制电脑（需要语音模型连接可用）。',
      tier: 'common',
    },
    llmEndpoint: {
      label: '指令模式模型端点',
      help:
        '指令操作模式独立使用的模型接口根（独立于后台任务模型，不与后者混用），OpenAI 兼容接口，如 https://api.deepseek.com（自动补 /chat/completions）。' +
        recommendedModelsNote(),
      tier: 'common',
    },
    llmModel: {
      label: '指令模式模型名',
        '指令操作模式独立使用的模型名，即请求 body 里的 model 字段（独立于后台任务模型，不与后者混用）。' +
        recommendedModelsNote(),
      label: '指令模式模型 API Key',
      help: '指令操作模式独立模型的密钥（独立于后台任务模型），明文存本地库；留空依次回退环境变量 CUA_LLM_API_KEY、DEEPSEEK_API_KEY。',
    llmTimeoutMs: { label: '指令模型超时（ms）', tier: 'advanced' },
      help: '发出后这么久还没出第一个动作，就再并行发一份同样的请求，用先出动作的那份（另一份立刻取消）。压住指令模型偶尔的慢请求，代价是偶尔多一次请求费用；0＝不补发。',
      tier: 'advanced',
    },
    prewarmEnabled: {
      label: '开启预热',
      help: '开口或会话开始时预先发一次极小请求（max_tokens=1，按预热间隔节流）热连接与前缀缓存；关闭后不发任何预热请求。',
      tier: 'common',
    },
    systemPromptZh: {
      label: '指令模型系统提示词（中文）',
      help: 'asr 路线（后台指令模型直接控制）的系统提示词，界面语言为中文（或未设置）时使用；留空用内置默认。',
      tier: 'advanced',
    },
    systemPromptEn: {
      label: '指令模型系统提示词（英文）',
      help: 'asr 路线（后台指令模型直接控制）的系统提示词，界面语言为非中文时使用；留空用内置默认。',
      tier: 'advanced',
    },
    o5PromptZh: {
      label: 'MiniCPM-o 5.5 提示词（中文）',
      help: 'o5 路线（MiniCPM-o 5.5 控制 / Freefall 模式）的系统提示词，界面语言为中文（或未设置）时使用；留空用内置默认。',
      tier: 'advanced',
    },
    o5PromptEn: {
      label: 'MiniCPM-o 5.5 提示词（英文）',
      help: 'o5 路线（MiniCPM-o 5.5 控制 / Freefall 模式）的系统提示词，界面语言为非中文时使用；留空用内置默认。',
      help: '「开启预热」打开时，开口或会话开始时，若距上次请求超过这个间隔就先发一次极小请求热连接与前缀缓存；0＝不预热。',
    speculative: { label: '边说边规划', help: '说话过程中就用中途稿提前请求指令模型；定稿相似度 ≥85% 时直接用这份规划（asr 入口）。', tier: 'advanced' },
        'always＝每次看屏幕都附一张截图给指令模型（默认；模型能看到元素列表读不出的界面，并按截图坐标点击）；' +
        'auto＝只在元素列表读不出多少时附；off＝只给元素列表。需要在系统设置里给应用开「屏幕录制」权限；截图会发送给指令模型服务。',
        '和上次发给指令模型的截图相比，画面变化（按格子比较亮度）不超过这个比例就沿用上次那张（默认 0.01＝1%：光标闪烁、时钟走字不算变化），' +
      help: '指令模型能看到最近几轮的指令、截图与执行结果（能接着上一句说，如回答它的提问、「再点下一个」）；超过后砍掉前一半。0＝不带历史。闲置 5 分钟自动清空。',
export interface CuaStatus extends CuaStatusView {
  permissions: NonNullable<CuaStatusView['permissions']>;
const UNKNOWN_PERMISSIONS: NonNullable<CuaStatusView['permissions']> = {
  accessibility: null,
  screen_recording: null,
  post_events: null,
  input_monitoring: null,
  microphone: null,
};

  /** 界面语言（决定提示词语言；缺省沿用最近一次音频会话记录的语言）。 */
  locale?: string;
}

/** MiniCPM-o 5.5 freefall live 会话的打开选项（interaction-bridge 接线用）。 */
export interface CuaLiveSessionOptions {
  emit: (event: CuaEvent) => void;
  locale?: string;
  signal?: AbortSignal;
  private permissions: NonNullable<CuaStatusView['permissions']> = { ...UNKNOWN_PERMISSIONS };
  private permissionsInflight: Promise<void> | undefined;
  private readonly overlayListeners = new Set<(event: CuaOverlayEvent) => void>();
  /** MiniCPM-o 5.5 freefall live 会话（dispose 时关闭）。 */
  private readonly liveSessions = new Set<CuaLiveSession>();
  /** 最近一次报告的界面语言（音频会话；runCommand 未带 locale 时沿用）。 */
  private lastLocale: string | undefined;
      plannerConfig: (locale) => {
        return this.plannerConfig(locale);
      overlay: (event) => this.broadcastOverlay(event),
      for (const session of this.liveSessions) session.close();
      this.liveSessions.clear();
  /** 预热开关（prewarmEnabled）。 */
  get prewarmEnabled(): boolean {
    return this.config.prewarmEnabled;
  /** 是否允许发预热请求：prewarmEnabled 打开且预热间隔 > 0。 */
  private prewarmAllowed(): boolean {
    return this.config.prewarmEnabled && this.config.prewarmIntervalSec > 0;
  /** 指令模型系统提示词（按界面语言选中文/英文版；空白回退对应的内置默认）。 */
  plannerPrompt(locale?: string): string {
    const lang = cuaPromptLanguage(locale);
    const custom = (lang === 'en' ? this.config.systemPromptEn : this.config.systemPromptZh).trim();
    if (custom !== '') return custom;
    return lang === 'en' ? DEFAULT_CUA_SYSTEM_PROMPT_EN : DEFAULT_CUA_SYSTEM_PROMPT;
  }

  /** MiniCPM-o 5.5 freefall 提示词（按界面语言选中文/英文版；空白回退对应的内置默认）。 */
  o5Prompt(locale?: string): string {
    const lang = cuaPromptLanguage(locale);
    const custom = (lang === 'en' ? this.config.o5PromptEn : this.config.o5PromptZh).trim();
    if (custom !== '') return custom;
    return lang === 'en' ? DEFAULT_CUA_O5_PROMPT_EN : DEFAULT_CUA_O5_PROMPT_ZH;
  plannerConfig(locale?: string): CuaPlannerConfig {
    const lang = cuaPromptLanguage(locale);
      systemPrompt: this.plannerPrompt(lang),
      locale: lang,
  /** 读辅助进程的全部权限状态（辅助功能 / 录屏 / 事件投递 / 输入监听 / 麦克风）。 */
  refreshPermissions(): Promise<void> {
    if (this.permissionsInflight !== undefined) return this.permissionsInflight;
    const run = (async () => {
      const helper = this.helper;
      if (!helper?.running) return;
      try {
        const { result } = await helper.request<Partial<CuaPermissionStatus>>('permissions', {}, { timeoutMs: 1_500 });
        this.permissions = {
          accessibility: typeof result.accessibility === 'boolean' ? result.accessibility : null,
          screen_recording: typeof result.screen_recording === 'boolean' ? result.screen_recording : null,
          post_events: typeof result.post_events === 'boolean' ? result.post_events : null,
          input_monitoring: typeof result.input_monitoring === 'boolean' ? result.input_monitoring : null,
          microphone: typeof result.microphone === 'boolean' ? result.microphone : null,
        };
      } catch {
        // 读不到就保留上一次的值
      }
    })().finally(() => {
      if (this.permissionsInflight === run) this.permissionsInflight = undefined;
    });
    this.permissionsInflight = run;
    return run;
  }

  /** 请求系统权限（弹授权框）：并行的系统请求都发一遍，返回请求后的状态（已授权的不再弹）。 */
  async requestPermissions(_which?: CuaPermission[]): Promise<CuaPermissionStatus> {
    const helper = await this.ensureHelper();
    if (helper === undefined) {
      return { accessibility: false, screen_recording: false, post_events: false, input_monitoring: false, microphone: false };
    }
      const { result } = await helper.request<Partial<CuaPermissionStatus>>('permissions.request', {}, { timeoutMs: 6_000 });
      this.permissions = {
        accessibility: typeof result.accessibility === 'boolean' ? result.accessibility : null,
        screen_recording: typeof result.screen_recording === 'boolean' ? result.screen_recording : null,
        post_events: typeof result.post_events === 'boolean' ? result.post_events : null,
        input_monitoring: typeof result.input_monitoring === 'boolean' ? result.input_monitoring : null,
        microphone: typeof result.microphone === 'boolean' ? result.microphone : null,
      };
    } catch (error) {
      this.log(`[cua] 请求权限失败：${error instanceof Error ? error.message : String(error)}`);
      await this.refreshPermissions();
    return {
      accessibility: this.permissions.accessibility === true,
      screen_recording: this.permissions.screen_recording === true,
      post_events: this.permissions.post_events === true,
      input_monitoring: this.permissions.input_monitoring === true,
      microphone: this.permissions.microphone === true,
    };
  }

  /** 打开系统设置的对应隐私面板。 */
  async openPermissionPane(pane: CuaPermission): Promise<boolean> {
    const anchor = CUA_SETTINGS_PANES[pane];
    const url = `x-apple.systempreferences:com.apple.preference.security?${anchor}`;
    return new Promise((resolve) => {
      execFile('/usr/bin/open', [url], (error) => resolve(error === null));
    });
  }

  // ─── 覆盖层事件 ───

  /** 覆盖层事件广播给所有订阅者（admin-server /ws/cua-overlay 的各覆盖层窗口）。 */
  broadcastOverlay(event: CuaOverlayEvent): void {
    for (const listener of this.overlayListeners) {
      try {
        listener(event);
      } catch {
        // 单个订阅者出错不影响其它
      }
    }
  }

  subscribeOverlay(listener: (event: CuaOverlayEvent) => void): () => void {
    this.overlayListeners.add(listener);
    return () => {
      this.overlayListeners.delete(listener);
    };
  /** 节流预热：prewarmEnabled 打开、预热间隔 > 0 且距上次请求超过 prewarmIntervalSec 才发一次 max_tokens=1。 */
  prewarm(locale?: string): void {
    if (!this.prewarmAllowed()) return;
    const config = this.plannerConfig(locale);
  /** 会话开始时调用：拉起辅助进程、读应用清单、预热指令模型（关闭预热或间隔为 0 时整个跳过）。 */
  warmUp(locale?: string): void {
    if (!this.prewarmAllowed()) return;
    void this.ensureHelper().then(() => this.prewarm(locale));
   * 关闭预热或间隔为 0 时整个跳过。
  onSpeechStart(locale?: string): void {
    if (!this.prewarmAllowed()) return;
    void screen.then((value) => this.warmScreen(value, locale)).catch(() => undefined);
  private warmScreen(screen: CuaHelperObserveResult | undefined, locale?: string): void {
    if (!this.prewarmAllowed()) return;
    const lang = cuaPromptLanguage(locale);
    const config = this.plannerConfig(lang);
      this.prewarm(lang);
    const content = renderUserContent({ command: '', screen, turns }, lang);
    if (turns.length > 0 && head?.type === 'text' && head.text === sameScreenText(lang)) {
    const key = `${lang}|${turns.length}|${screen.screenshot?.seq ?? ''}|${screen.screenshot?.base64.length ?? 0}|${content.map((part) => (part.type === 'text' ? part.text : '')).join('|')}`;
      const message = '指令模式模型未配置 API Key（cua.llmApiKey 或环境变量 CUA_LLM_API_KEY / DEEPSEEK_API_KEY）';
      locale: cuaPromptLanguage(options.locale ?? this.lastLocale),
  /** asr 路线：开一路麦克风会话（PCM16 16kHz mono），事件经 onEvent 推出。options.locale 决定提示词语言。 */
  openAudioSession(onEvent: (event: CuaEvent) => void, options?: CuaAudioSessionOptions): CuaAudioSession {
    if (options?.locale !== undefined) this.lastLocale = options.locale;
    const locale = cuaPromptLanguage(this.lastLocale);
      return { feed: () => {}, text: (text) => void this.runCommand(text, { emit: onEvent, locale }), cancel: () => {}, close: () => {} };
    this.warmUp(locale);
      locale,
      onSpeechStart: () => this.onSpeechStart(locale),
  /**
   * o5 路线（MiniCPM-o 5.5 控制 / Freefall 模式）：开一条 live 会话，MiniCPM-o 5.5 的每次工具调用经 callTool 执行；
   * 整个会话共用一个 commandId 与持久上下文。插件停用时回一条 error 事件，callTool 恒回失败。
   */
  openLiveSession(options: CuaLiveSessionOptions): CuaLiveSession {
    const locale = cuaPromptLanguage(options.locale ?? this.lastLocale);
    if (!this.enabled) {
      const message = this.disabledNotice();
      options.emit({ type: 'cua.event', kind: 'error', route: 'o5', message, ts: Date.now() });
      const errorText = JSON.stringify({ ok: false, error: message });
      return {
        commandId: `cua-live-${randomUUID().slice(0, 8)}`,
        callTool: async () => ({ ok: false, text: errorText, label: 'cua' }),
        close: () => {},
      };
    }
    const session = this.runner.beginLiveSession({
      emit: options.emit,
      overlay: (event) => this.broadcastOverlay(event),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      locale,
    });
    const tracked: CuaLiveSession = {
      get commandId() {
        return session.commandId;
      },
      callTool: (call) => session.callTool(call),
      close: () => {
        this.liveSessions.delete(tracked);
        session.close();
      },
    };
    this.liveSessions.add(tracked);
    void this.ensureHelper();
    return tracked;
  }

  /** 取当前屏幕的一帧（JPEG base64），供 MiniCPM-o 5.5 看屏幕视频用；辅助进程不可用 / 失败返回 undefined。 */
  async captureVideoFrame(): Promise<string | undefined> {
    const helper = await this.ensureHelper();
    if (helper === undefined) return undefined;
    this.syncScreenStream();
    const shot = await this.requestScreenshot(SCREENSHOT_TIMEOUT_MS).catch(() => undefined);
    return shot?.base64;
  }

    if (!llmConfigured) reasons.push('指令模式模型未配置 API Key');
    if (this.permissions.accessibility === false) reasons.push('未授予辅助功能权限');
    if (this.permissions.screen_recording === false) reasons.push('未授予屏幕录制权限（看不到屏幕）');
      accessibility: this.permissions.accessibility,
      permissions: { ...this.permissions },
      planner: { endpoint: this.config.llmEndpoint, model: this.config.llmModel },
    openAudioSession: (onEvent, options) => center.openAudioSession(onEvent, options),
    status: async () => {
      // 拉起辅助进程并读到最新的系统权限状态再返回（首次进设置/桌宠页时权限是真实的，不是 null）
      const helper = await center.ensureHelper();
      if (helper?.running === true) await center.refreshPermissions();
    subscribeOverlay: (onEvent) => center.subscribeOverlay(onEvent),
    requestPermissions: (which) => center.requestPermissions(which),
    openPermissionPane: (pane) => center.openPermissionPane(pane),
