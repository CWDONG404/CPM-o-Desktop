/**
 * 有信息量的进度汇报（progress-report.ts + progress-speech.ts）：
 * - progressActivityOf：从任务中间消息抽「正在做什么 / 拿到了什么 / 做了多少」——搜索词、网页标题、计数、后台前导、子智能体自述；
 * - describeRunningTask / speakTaskProgress：四处共用的一句话，按预算取舍（被动回答 ≤80 字，主动 / 补报 ≤54 字），
 *   不念轮次、英文工具名、网址、路径、JSON、推理；英文会话有对应句式；
 * - 回归 2026-10-15 体验反馈与本机台账：旧句「还在办：第3轮，同时做4件事，已完成4件，已用25秒」被前台照念，用户听不出查到了什么。
 * 夹具按本机真库 task_8b1bedb3（整理近期科技新闻热点，10-13）的消息形状构造（tool_call 内容「工具名 参数」、
 * web_search 结果带搜索卡片、read_web 结果带「标题：」行）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { Context } from 'cordis';
import type { BrainTaskMessage, BrainTaskProgress, O5ClientEvent } from '@cpmo/protocol';
import type { LlmClient } from '../src/plugins/brain';
import { createLocaleHarness, startLocaleSession, waitFor } from './prompt-locale-harness';
import {
  PROGRESS_ANSWER_MAX_CHARS,
  PROGRESS_NOTICE_BODY_MAX_CHARS,
  describeRunningTask,
  findingOf,
  formatSecondsEn,
  formatSecondsZh,
  progressActivityOf,
  progressKey,
  recentUpdates,
  spokenNote,
  subagentSaying,
} from '../src/plugins/interaction-bridge/progress-report';
import { speakProgressUpdates, speakSessionProgress, speakTaskProgress, type ProgressSpeechTask } from '../src/plugins/interaction-bridge/progress-speech';

const T0 = 1_791_885_741_223;

let seq = 0;
function msg(kind: BrainTaskMessage['kind'], content: string, extra: Partial<BrainTaskMessage> = {}): BrainTaskMessage {
  seq += 1;
  return {
    seq,
    taskId: 'task_news',
    role: kind === 'tool_result' || kind === 'subagent' ? 'tool' : kind === 'control' ? 'user' : 'assistant',
    kind,
    content,
    iteration: 1,
    ts: T0 + seq * 1_000,
    ...extra,
  };
}

function progress(round: number, phase: BrainTaskProgress['phase'], extra: Partial<BrainTaskProgress> = {}): BrainTaskProgress {
  return { round, maxRounds: 100, phase, elapsedMs: 0, ts: T0, ...extra };
}

function call(tool: string, args: Record<string, unknown>, iteration: number): BrainTaskMessage {
  return msg('tool_call', `${tool} ${JSON.stringify(args)}`, { iteration, tool: { name: tool, callId: `call_${seq + 1}` } });
}

function searchResult(query: string, titles: string[], iteration: number): BrainTaskMessage {
  const lines = titles.map((title, index) => `${index + 1}. ${title}（https://example.com/${index}）：摘要`);
  return msg('tool_result', `[web_search] 搜到 ${titles.length} 条（来源 anysearch_free，外部网页内容未核实，引用附 URL）：\n${lines.join('\n')}`, {
    iteration,
    card: { type: 'list', title: `「${query}」搜索结果`, rows: titles.map((title) => ({ title, subtitle: '摘要', trailing: 'https://example.com' })) },
  } as Partial<BrainTaskMessage>);
}

/** 真库 task_8b1bedb3 的前三轮：两批并行搜索、一批并行读网页，第 4 轮在推理（73 s 时用户问了进度）。 */
function newsTaskMessages(): BrainTaskMessage[] {
  seq = 0;
  return [
    msg('thinking', '用户要求整理近期科技新闻热点并做简要讲解……让我先搜索最近的科技新闻。'),
    msg('progress', '第 1/100 轮·并行执行 2 个工具：web_search、web_search', { progress: progress(1, 'tool', { tool: 'web_search、web_search', parallel: { total: 2, done: 0, tools: ['web_search', 'web_search'] } }) }),
    call('web_search', { query: '2026年10月 科技新闻热点', maxResults: 10 }, 1),
    call('web_search', { query: '2026 October tech news AI technology', maxResults: 10 }, 1),
    searchResult('2026年10月 科技新闻热点', ['科技创新', '科技动态'], 1),
    searchResult('2026 October tech news AI technology', ['The 13 next big things in applied AI for 2026'], 1),
    msg('control', '【新管道】tc_000002：近期科技新闻热点的整理与讲解，请继续推进', { iteration: 2 }),
    call('web_search', { query: '2026年10月 AI智能体 安全漏洞 新闻', maxResults: 10 }, 2),
    call('web_search', { query: '2026 Nobel Prize science technology winners', maxResults: 10 }, 2),
    call('web_search', { query: '2026年10月 太空旅游 亚轨道飞行 科技突破', maxResults: 10 }, 2),
    searchResult('2026年10月 AI智能体 安全漏洞 新闻', ['2026 年末人工智能安全面临的主要威胁'], 2),
    searchResult('2026 Nobel Prize science technology winners', ['All Nobel Prizes 2026'], 2),
    searchResult('2026年10月 太空旅游 亚轨道飞行 科技突破', ['2026年的太空旅游：费用是多少？'], 2),
    call('read_web', { url: 'https://www.nobelprize.org/all-nobel-prizes-2026/' }, 3),
    call('read_web', { url: 'https://spacemapper.cn/zh-cn/info/news/1512350377050113.html' }, 3),
    call('read_web', { url: 'https://k.sina.com.cn/article_7857201856_1d45362c001908qrk0.html?from=tech' }, 3),
    msg('tool_result', '[read_web] 已读取 https://k.sina.com.cn/article_7857201856.html\n标题：新浪人工智能热点小时报丨2026年10月12日19时_今日实时人工智能热点速递|AI|东盟\n正文……', { iteration: 3 }),
    msg('tool_result', '[read_web] 已读取 https://spacemapper.cn/zh-cn/info/news/1512350377050113.html\n标题：从太空祝福到亚轨道首飞：2026年10月2日中国航空航天领域动态观察 - 太空地图\n正文……', { iteration: 3 }),
    msg('tool_result', '[read_web] 已读取 https://www.nobelprize.org/all-nobel-prizes-2026/\n标题：All Nobel Prizes 2026 - NobelPrize.org\n正文……', { iteration: 3 }),
    msg('progress', '第 4/100 轮·推理中（已运行 30s）', { iteration: 4, progress: progress(4, 'thinking', { elapsedMs: 30_004 }) }),
  ];
}

const newsTask = (messages: BrainTaskMessage[], snapshot: BrainTaskProgress | undefined): ProgressSpeechTask => ({
  request: '整理近期科技新闻热点，并做简要讲解。',
  status: 'running',
  createdAt: T0,
  ...(snapshot !== undefined ? { progress: snapshot } : {}),
  activity: progressActivityOf(messages, snapshot, 'zh'),
});

/** 念给用户的句子里绝不能出现的东西（内部术语 / 英文工具名 / 网址 / 路径 / JSON）。 */
const HIDDEN = [/第\s*\d+\s*(?:\/\s*\d+\s*)?轮/u, /web_search|read_web|run_agent|shell|file_write|no_such_tool|mcp_/u, /https?:\/\//u, /\/Users\//u, /[{}]/u, /phase|thinking|tool_call/u];
function expectSpeakable(line: string): void {
  for (const pattern of HIDDEN) expect(line, `${line} 不应命中 ${pattern}`).not.toMatch(pattern);
}

describe('progressActivityOf：从中间消息抽进度事实', () => {
  it('真库形状（task_8b1bedb3 @73s）：计数按类别、最近发现 = 最新读完的网页标题（去站名）、推理阶段没有在执行的调用', () => {
    const messages = newsTaskMessages();
    const activity = progressActivityOf(messages, messages[messages.length - 1]!.progress, 'zh');
    expect(activity.done).toEqual({ search: 5, read: 3, command: 0, write: 0, other: 0 });
    expect(activity.finding).toEqual({ kind: 'read', title: 'All Nobel Prizes 2026' });
    expect(activity.running).toEqual([]);
    expect(activity.stepStartedAt).toBeUndefined(); // 只有工具执行阶段才有「这一步」
  });

  it('并行批次做了一半：在执行的 = 最新一轮里还没结果的调用（带搜索词）；进度先于 tool_call 消息到时按快照补工具名', () => {
    seq = 0;
    const batch = progress(2, 'tool', { tool: 'web_search、web_search', parallel: { total: 3, done: 1, tools: ['web_search', 'web_search'] } });
    const messages = [
      call('web_search', { query: '2026年上半年 汽车 品牌 销量' }, 2),
      call('web_search', { query: '2026上半年 比亚迪 营收' }, 2),
      call('web_search', { query: '2026上半年 中国 汽车 市场规模' }, 2),
      searchResult('2026年上半年 汽车 品牌 销量', ['乘联会：上半年乘用车零售'], 2),
    ];
    const activity = progressActivityOf(messages, batch, 'zh');
    expect(activity.running.map((step) => step.target)).toEqual(['2026上半年 比亚迪 营收', '2026上半年 中国 汽车 市场规模']);
    expect(activity.finding).toEqual({ kind: 'searched', query: '2026年上半年 汽车 品牌 销量', count: 1 });
    expect(activity.stepStartedAt).toBe(messages[2]!.ts);
    // 进度已报、tool_call 消息还没到：按快照的工具名补，不带参数
    expect(progressActivityOf([], progress(1, 'tool', { tool: 'read_web' }), 'zh').running).toEqual([{ tool: 'read_web' }]);
  });

  it('参数与结果只取白名单要点：带网址 / JSON / 路径的搜索词不要；文件只给种类；shell 命令行不进来', () => {
    seq = 0;
    const tool = (name: string, args: Record<string, unknown>) => progressActivityOf([call(name, args, 1)], progress(1, 'tool', { tool: name }), 'zh').running[0];
    expect(tool('web_search', { query: 'site:https://a.com/x 天气' })?.target).toBe('site: 天气');
    expect(tool('web_search', { query: '{"a":1}' })?.target).toBeUndefined();
    expect(tool('web_search', { query: '/Users/me/notes/a.md' })?.target).toBeUndefined();
    expect(tool('file_write', { path: 'report/ai-news.html', content: 'x'.repeat(10) })).toEqual({ tool: 'file_write', fileKind: 'web' });
    expect(tool('shell', { cmd: 'rm -rf /tmp/x' })).toEqual({ tool: 'shell' });
    expect(tool('map_search', { origin: '大钟寺', destination: '五道口', mode: 'car' })).toEqual({ tool: 'map_search', route: { from: '大钟寺', to: '五道口' } });
    // 截断的长参数（file_write 正文 2KB 截断）：JSON 解析失败也能按字段认出文件种类
    const truncated = msg('tool_call', `file_write {"path": "lottery.html", "content": "${'<div>'.repeat(500)}`, { tool: { name: 'file_write' } });
    expect(progressActivityOf([truncated], progress(1, 'tool', { tool: 'file_write' }), 'zh').running).toEqual([{ tool: 'file_write', fileKind: 'web' }]);
  });

  it('结果要点：失败 / 没搜到 / 没正文 / 写好网页 / 地图；失败只说最新那个（后面的步骤成功了就不再说「刚才没成功」）', () => {
    seq = 0;
    const result = (content: string) => findingOf(msg('tool_result', content));
    expect(result('[web_search] [工具失败] web_search：timeout')).toEqual({ kind: 'failed', category: 'search' });
    expect(result('[shell] 执行失败（exit=2）  [stderr] unknown flag')).toEqual({ kind: 'failed', category: 'command' });
    expect(result('[shell] 执行成功（exit=0） ok')).toBeUndefined();
    expect(result('[web_search] 没有搜到"火星天气"的相关结果（tavily: 0）。')).toEqual({ kind: 'search_empty' });
    expect(result('[read_web] 已读取 https://wiki.example.com/page/x，但页面没有可提取的正文文本。')).toEqual({ kind: 'read_empty' });
    expect(result('[file_write] 已写入 ai-news.html（4897 字节）。')).toEqual({ kind: 'wrote', file: 'web' });
    expect(result('[map_search] 高德找到 5 个「五道口」相关地点（北京）：\n1. 五道口｜…')).toEqual({ kind: 'places', count: 5 });
    expect(result('[publish_content_block] 已备好内容卡片 [blk_9]：飞书最新版本更新（28 行）。任务结束时…')).toEqual({ kind: 'block', title: '飞书最新版本更新' });
    const shell = (ok: boolean) => msg('tool_result', ok ? '[shell] 执行成功（exit=0）' : '[shell] 执行失败（exit=1）');
    const calls = [call('shell', { cmd: 'a' }, 1), call('shell', { cmd: 'b' }, 1)];
    expect(progressActivityOf([...calls, shell(true), shell(false)], progress(1, 'thinking'), 'zh').finding).toEqual({ kind: 'failed', category: 'command' });
    expect(progressActivityOf([...calls, shell(false), shell(true)], progress(1, 'thinking'), 'zh').finding).toBeUndefined();
  });

  it('后台前导（progress.note）：只认工具阶段的模型前导；并行批次的「X 已完成」占位、英文前导、寒暄不念；Markdown / 网址去掉', () => {
    const noteOf = (note: string, phase: BrainTaskProgress['phase'] = 'tool') => progressActivityOf([], progress(2, phase, { tool: 'shell', note }), 'zh').note;
    expect(noteOf('数据已齐，现在绘制折线图（近几年GDP趋势）和饼状图（2025年三大产业占比）。')).toBe('数据已齐，现在绘制折线图（近几年GDP趋势）和饼…');
    expect(noteOf('web_search 已完成')).toBeUndefined();
    expect(noteOf("I'll have Codex build a self-contained HTML page on the latest AI developments")).toBeUndefined();
    expect(noteOf('好的。')).toBeUndefined();
    expect(noteOf('好的。我现在立即帮你创建会议。')).toBe('我现在立即帮你创建会议');
    expect(noteOf('取消会议需要额外的授权。请用飞书扫码授权一下: https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=x')).toBe('取消会议需要额外的授权');
    expect(noteOf('**文档已经写好了**，我现在把它在浏览器里打开给你看。')).toBe('文档已经写好了，我现在把它在浏览器里打开给你看');
    // 推理 / 收尾阶段的 note 是 brain 自己写的内部说明（「结论说做了但没做过，核实中」），不念
    expect(noteOf('结论说做了但没做过，核实中', 'thinking')).toBeUndefined();
    // 英文会话反过来：中文前导不念
    expect(spokenNote('数据已齐，现在绘制折线图', 'en')).toBeUndefined();
    expect(spokenNote('Data is ready, now drawing the charts.', 'en')).toBe('Data is ready, now drawing the charts');
  });

  it('子智能体自述：只认「说」「计划」，取最后一个完整句；150 字尾巴开头的半句丢掉；工具调用与开场白不念', () => {
    expect(subagentSaying('[子 Agent codex] 说：目录目前为空（仅有运行环境元数据），可以直接新建目标文件。我将按五个主题组织内容。', 'zh')).toBe('我将按五个主题组织内容');
    const tail = `说：${'很长的半句'.repeat(26)}。底部再列出全部唯一引用，保证每条素材都可追溯。`;
    expect(subagentSaying(`[子 Agent codex] ${tail}`, 'zh')).toBe('底部再列出全部唯一引用，保证每条素材都可追溯');
    expect(subagentSaying('[子 Agent codex] 调用 git status --short -- ai-news.html：{"command":"git status"}', 'zh')).toBeUndefined();
    expect(subagentSaying('[子 Agent claude] 开始：Claude Code（acp）', 'zh')).toBeUndefined();
  });
});

describe('describeRunningTask / speakTaskProgress：四处共用的一句', () => {
  it('真库 task_8b1bedb3 @73s：旧句「还在办：第4轮，正在分析，已用60秒。」→ 新句说清做了什么、看到了什么、现在在干什么', () => {
    const messages = newsTaskMessages();
    const line = speakTaskProgress(newsTask(messages, messages[messages.length - 1]!.progress), T0 + 73_000);
    expect(line).toBe('还在办：已经搜了5次、看了3个网页，刚看完「All Nobel Prizes 2026」；现在在分析刚拿到的结果，已用1分13秒。');
    expect(Array.from(line).length).toBeLessThanOrEqual(PROGRESS_ANSWER_MAX_CHARS);
    expectSpeakable(line);
  });

  it('主动进度 / 补报预算（≤54 字、带主题）：按信息量取舍，装不下就先丢计数、再丢主题，句子始终完整', () => {
    const messages = newsTaskMessages();
    const task = newsTask(messages, messages[messages.length - 1]!.progress);
    const notice = speakTaskProgress(task, T0 + 73_000, { maxChars: PROGRESS_NOTICE_BODY_MAX_CHARS, withTopic: true });
    expect(Array.from(notice).length).toBeLessThanOrEqual(PROGRESS_NOTICE_BODY_MAX_CHARS);
    expect(notice).toMatch(/还在办：.+已用1分13秒。$/u);
    expect(notice).not.toMatch(/…。$|…，/u); // 不是被硬截断的半句
    expectSpeakable(notice);
  });

  it('工具执行中：带搜索词；并行批次说「同时搜N个」；一步跑满 60 s 补「这一步已用」；收尾说「快好了」', () => {
    seq = 0;
    const running = (steps: BrainTaskMessage[], snapshot: BrainTaskProgress, now: number): string =>
      speakTaskProgress({ request: '帮我查一下今年上半年汽车行业各品牌的销量和营收', status: 'running', createdAt: T0, progress: snapshot, activity: progressActivityOf(steps, snapshot, 'zh') }, now);
    const one = [call('web_search', { query: '2026上半年 比亚迪 营收' }, 1)];
    expect(running(one, progress(1, 'tool', { tool: 'web_search' }), T0 + 5_000)).toBe('还在办：正在搜「2026上半年 比亚迪 营收」，已用5秒。');
    const batch = [call('web_search', { query: '上半年 汽车 销量' }, 2), call('web_search', { query: '上半年 汽车 营收' }, 2)];
    const parallel = progress(2, 'tool', { tool: 'web_search、web_search', parallel: { total: 2, done: 0, tools: ['web_search', 'web_search'] } });
    expect(running(batch, parallel, T0 + 20_000)).toBe('还在办：正在同时搜2个关键词，比如「上半年 汽车 销量」，已用20秒。');
    const slow = running(one, progress(1, 'tool', { tool: 'web_search' }), one[0]!.ts + 90_000);
    expect(slow).toContain('这一步已用1分30秒');
    expect(running([], progress(3, 'finalizing'), T0 + 61_000)).toBe('快好了：正在整理结论，已用1分1秒。');
    expect(speakTaskProgress({ request: 'x', status: 'running', createdAt: T0 }, T0 + 3_000)).toBe('还在办：刚开始处理，已用3秒。');
  });

  it('后台前导与子智能体自述：「后台说「…」」「它刚说「…」」；没有 activity 的旧调用方照样能说（按快照的工具名）', () => {
    const note = progress(2, 'tool', { tool: 'file_write', note: '数据已齐，现在绘制折线图和饼状图。' });
    seq = 0;
    const steps = [call('file_write', { path: 'gdp.html', content: '<html>' }, 2)];
    const line = speakTaskProgress({ request: '查近几年GDP数据并绘图', status: 'running', createdAt: T0, progress: note, activity: progressActivityOf(steps, note, 'zh') }, T0 + 40_000);
    expect(line).toBe('还在办：正在写网页文件，后台说「数据已齐，现在绘制折线图和饼状图」，已用40秒。');
    const agent = speakTaskProgress(
      { request: '写抽奖页面', status: 'running', createdAt: T0, progress: progress(1, 'tool', { tool: 'run_agent' }), subagentNote: '页面已生成，正在自测' },
      T0 + 50_000,
    );
    expect(agent).toBe('还在办：正在等子智能体做完，它刚说「页面已生成，正在自测」，已用50秒。');
  });

  it('多任务合并句：每件事说阶段（带搜索词，放不下先去搜索词）；在等用户的直接说问题', () => {
    seq = 0;
    const weather = progress(1, 'tool', { tool: 'web_search' });
    const tasks: ProgressSpeechTask[] = [
      { request: '查明天北京的天气', status: 'running', createdAt: T0, progress: weather, activity: progressActivityOf([call('web_search', { query: '北京 明天 天气' }, 1)], weather, 'zh') },
      { request: '订去上海的机票', status: 'waiting_tool', createdAt: T0, pendingQuestion: '几个人出行？' },
    ];
    expect(speakSessionProgress(tasks, T0 + 10_000)).toBe('两件事在办：查明天北京的天气，正在搜「北京 明天 天气」；订去上海的机票，在等你确认：几个人出行？。');
    expect(Array.from(speakSessionProgress(tasks, T0 + 10_000, { maxChars: 40 })).length).toBeLessThanOrEqual(40);
  });

  it('coding 前台：合并句每项带上 agent（主题一样也分得清）；没 owner 的照旧', () => {
    const tasks: ProgressSpeechTask[] = [
      { request: '画一张结构图', owner: 'Claude Code', status: 'running', createdAt: T0 },
      { request: '画一张结构图', owner: 'Codex', status: 'waiting_tool', createdAt: T0, pendingQuestion: '要几种配色？' },
    ];
    const line = speakSessionProgress(tasks, T0 + 10_000);
    expect(line).toMatch(/^两件事在办：Claude Code：画一张结构图，[^；]+；Codex：画一张结构图，在等你确认：要几种配色？。$/);
    expect(speakSessionProgress(tasks, T0 + 10_000, { locale: 'en' })).toContain('Codex: ');
  });

  it('英文会话：句子骨架是英文，搜索词 / 标题保留原文；用时按 min / s；终态与提问也有英文说法', () => {
    const messages = newsTaskMessages();
    const snapshot = messages[messages.length - 1]!.progress;
    const en = speakTaskProgress(
      { request: 'Summarize recent tech news', status: 'running', createdAt: T0, ...(snapshot !== undefined ? { progress: snapshot } : {}), activity: progressActivityOf(messages, snapshot, 'en') },
      T0 + 73_000,
      { locale: 'en' },
    );
    expect(en).toBe('Still working on it: 5 searches and 3 pages read so far, just read "All Nobel Prizes 2026"; now going through what it found, 1 min 13 s in.');
    expect(speakTaskProgress({ request: 'x', status: 'done', createdAt: T0, result: 'Sunny, 25°C' }, T0, { locale: 'en' })).toBe("It's done: Sunny, 25°C");
    expect(speakTaskProgress({ request: 'x', status: 'failed', createdAt: T0, failureKind: 'max_rounds' }, T0, { locale: 'en' })).toBe("It didn't work out: it took too many steps to finish.");
    expect(speakTaskProgress({ request: 'x', status: 'running', createdAt: T0, pendingQuestion: 'Which city?', questionByVoice: true }, T0, { locale: 'en' })).toBe(
      'Still waiting for you to confirm: Which city? Just say it.',
    );
    expect(speakSessionProgress([], T0, { locale: 'en' })).toBe('No background tasks are running right now.');
    expect(describeRunningTask({ request: 'Check Beijing weather', createdAt: T0 }, T0 + 2_000, { locale: 'en', withTopic: true, topic: 'Check Beijing weather' })).toBe(
      'Still working on "Check Beijing weather": just getting started, 2 seconds in.',
    );
  });

  it('用时口语化与内容键：分秒说法；去掉用时（中英文两种写法）后同一进度的键相同', () => {
    expect([formatSecondsZh(9), formatSecondsZh(60), formatSecondsZh(73), formatSecondsZh(3_725)]).toEqual(['9秒', '1分钟', '1分13秒', '1小时2分']);
    expect([formatSecondsEn(1), formatSecondsEn(73), formatSecondsEn(120)]).toEqual(['1 second', '1 min 13 s', '2 min']);
    expect(progressKey('还在办：正在搜「天气」，已用9秒。')).toBe(progressKey('还在办：正在搜「天气」，已用1分13秒。'));
    expect(progressKey('还在办：正在等子智能体做完，已用2分钟，这一步已用1分30秒。')).toBe(progressKey('还在办：正在等子智能体做完，已用3分钟，这一步已用2分钟。'));
    expect(progressKey('Still working on it: 6 searches so far; now searching for "x", 52 seconds in.')).toBe(
      progressKey('Still working on it: 6 searches so far; now searching for "x", 1 min 3 s in.'),
    );
    expect(progressKey('已经搜了6次')).toBe('已经搜了6次'); // 计数不是用时，不去
  });

  it('after 增量：每步一句（开始搜「…」/ 刚看完「…」/ 刚才有一条命令没执行成功），相邻重复合并，只留最后 3 句', () => {
    seq = 0;
    const steps = [
      call('web_search', { query: '北京 明天 天气' }, 1),
      searchResult('北京 明天 天气', ['北京天气预报'], 1),
      call('read_web', { url: 'https://weather.example.com/beijing' }, 2),
      msg('tool_result', '[read_web] 已读取 https://weather.example.com/beijing\n标题：北京天气预报 - 中国天气网\n明天晴', { iteration: 2 }),
      call('shell', { cmd: 'curl https://x' }, 3),
      msg('tool_result', '[shell] 执行失败（exit=7）', { iteration: 3 }),
    ];
    expect(recentUpdates(steps, 'zh')).toEqual(['刚看完「北京天气预报」', '开始执行命令', '刚才有一条命令没执行成功']);
    expect(recentUpdates(steps.slice(0, 2), 'en')).toEqual(['started searching for "北京 明天 天气"', 'found 1 results for "北京 明天 天气"']);
    // 放不下 60 字：从最早的一句丢起，不在标题中间截断
    const pages = ['新浪人工智能热点小时报丨2026年10月12日', '从太空祝福到亚轨道首飞：2026年10月2日中国航空航天领域动态观察 - 太空地图', 'All Nobel Prizes 2026 - NobelPrize.org'].flatMap(
      (title, index) => [
        call('read_web', { url: `https://example.com/${index}` }, 3),
        msg('tool_result', `[read_web] 已读取 https://example.com/${index}\n标题：${title}\n正文`, { iteration: 3 }),
      ],
    );
    const update = speakProgressUpdates('还在办', pages, 9).split('\n')[1]!;
    expect(update).toBe('最近进展：开始看一个网页，刚看完「All Nobel Prizes 2026」。');
    expect(findingOf(msg('tool_result', '[read_web] 已读取 https://x.cn/a\n标题：中国、美国历年GDP数据比较 -- 快易理财网\n正文'))).toEqual({ kind: 'read', title: '中国、美国历年GDP数据比较' });
  });
});

describe('英文会话 · 整栈（真实 bridge + brain，后台模型挂起）', () => {
  const contexts: Context[] = [];
  afterEach(async () => {
    for (const ctx of contexts.splice(0)) {
      for (const task of ctx.brain?.list() ?? []) ctx.brain.cancel(task.id, { sessionClosed: true });
      await ctx.stop();
    }
  });

  it('session.start locale=en-US：查询形态回一句英文进度（英文口播指令包着），句子骨架里没有中文', async () => {
    const hanging: LlmClient = { chat: () => new Promise(() => {}) };
    const ctx = await createLocaleHarness(contexts, { llm: hanging });
    const { outbound, duplex } = await startLocaleSession(ctx, 'en-US');
    ctx.o5.handleServerEvent({ type: 'response.tool_call.done', tool_call_id: 'tc_main', name: 'delegate_task', args_raw: '{"message":"Weather in Beijing tomorrow?"}' });
    await waitFor(() => ctx.brain.list().length === 1);
    const task = ctx.brain.list()[0]!;
    ctx.o5.handleServerEvent({ type: 'response.tool_call.done', tool_call_id: 'tc_query', name: 'delegate_task', args_raw: JSON.stringify({ task_id: task.id }) });
    await waitFor(() => outbound.some((event) => event.type === 'input.tool_result' && event.tool_call_id === 'tc_query'));
    const result = (outbound.find((event) => event.type === 'input.tool_result' && event.tool_call_id === 'tc_query') as Extract<O5ClientEvent, { type: 'input.tool_result' }>).result;
    expect(result).toMatch(/^The background replied as follows\. .*: Still working on it: just getting started, \d+ seconds? in\.$/u);
    expect(/[㐀-鿿]/u.test(String(result))).toBe(false);
    duplex.stop();
  });
});
