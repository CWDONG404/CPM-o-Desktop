/**
 * 口播去 Markdown（interaction-bridge/spoken-text.ts，冒烟 C8）：用真实模型冒烟里的结论原文做样本——
 * 加粗 / 标题 / 列表 / 表格 / 分隔线 / 链接 / 域名 / emoji 都压成能直接念的口语纯文本，≤2048B；纯文本原样。
 */
import { describe, expect, it } from 'vitest';
import { toSpokenText } from '../src/plugins/interaction-bridge/spoken-text';
import { SMOKE_CONCLUSIONS } from './fixtures/smoke-conclusions';

const MARKUP = /\*\*|__|^#{1,6}\s|\||^\s*[-*+]\s|^-{3,}$|https?:\/\/|`/mu;
const EMOJI = /\p{Extended_Pictographic}/u;

describe('toSpokenText', () => {
  it('英文句号算句末：英文结论不再被补成「.。」；没有句末标点的照旧补「。」', () => {
    expect(toSpokenText('Tomorrow in Beijing will be sunny.')).toBe('Tomorrow in Beijing will be sunny.');
    expect(toSpokenText('# Weather\nSunny today.')).toBe('Weather。Sunny today.');
  });

  it.each(Object.keys(SMOKE_CONCLUSIONS))('冒烟结论 %s：不留 Markdown 记号、网址、emoji，≤2048B', (name) => {
    const spoken = toSpokenText(SMOKE_CONCLUSIONS[name]!);
    expect(spoken).not.toMatch(MARKUP);
    expect(spoken).not.toMatch(EMOJI);
    expect(spoken).not.toContain('\n');
    expect(Buffer.byteLength(spoken, 'utf8')).toBeLessThanOrEqual(2_048);
    expect(spoken.length).toBeGreaterThan(0);
  });

  it('表格按行压成「A：B，C」（表头与对齐行不念），主机名式域名去掉、括号里的出处域名去掉、正文品牌名保留', () => {
    const flight = toSpokenText(SMOKE_CONCLUSIONS['s3a-flight']!);
    expect(flight).toContain('08:30：10:40，约2小时10分，待确认。');
    expect(flight).not.toContain('起飞：到达');
    for (const host of ['m.ceair.com', 'airchina.com.cn']) expect(flight).not.toContain(host);
    expect(flight).toContain('东航；国航；携程/Trip.com 等平台也可比价。');
    const weather = toSpokenText(SMOKE_CONCLUSIONS['s2a-weather']!);
    expect(weather).toContain('上海：小雨，东风微风，最高 24℃，最低 20℃。');
    expect(weather).toContain('来源：国家气象中心，');
    expect(weather).not.toContain('nmc.cn');
  });

  it('连续列表项用「；」连成一句；标题、加粗、行内代码、分隔线、代码块都不念', () => {
    expect(toSpokenText('## 推荐\n- 赶时间选 **G1**；\n- 最早一班是 `G531`\n\n---\n结论')).toBe('推荐。赶时间选 G1；最早一班是 G531。结论。');
    expect(toSpokenText('看这段：\n```ts\nconst x = 1;\n```\n好了')).toBe('看这段。（代码见屏幕）好了。');
    expect(toSpokenText('详情见 [官网](https://example.com/path) ⚠️')).toBe('详情见 官网。');
  });

  it('澄清句 / 文本通道提问指令同样去 Markdown（问题里的加粗、列表不念）', async () => {
    const { clarificationSentence, standalonePromptText } = await import('../src/plugins/interaction-bridge/progress-speech');
    const prompt = {
      kind: 'question' as const,
      id: 'p',
      taskId: 't',
      createdAt: 0,
      expiresAt: 1,
      multiple: false,
      allowFreeText: true,
      question: '请确认 **出发城市**：\n- 北京\n- 上海',
      options: [],
    };
    for (const text of [clarificationSentence(prompt), standalonePromptText(prompt)]) {
      expect(text).not.toContain('**');
      expect(text).not.toContain('\n');
      expect(text).toContain('出发城市');
    }
  });

  it('纯文本原样（只规整空白）；超长截到 2048B', () => {
    expect(toSpokenText('明天北京晴，最高 26 度。')).toBe('明天北京晴，最高 26 度。');
    const long = toSpokenText('长'.repeat(3_000));
    expect(Buffer.byteLength(long, 'utf8')).toBeLessThanOrEqual(2_048);
  });
});

describe('前台口播出口去 Markdown（整栈）', () => {
  it('delegate_task 的结论回填是口语纯文本；工具日志与任务台账留原文', async () => {
    const { cleanupHarnesses, createHarness, final } = await import('./delegation-harness');
    const { vi } = await import('vitest');
    try {
      const h = await createHarness({ router: 'off' });
      h.delegate('flight', { message: '帮我查一下明天的航班' });
      const task = h.ctx.brain.list()[0]!;
      await vi.waitFor(() => expect(h.llm.pending).toBe(1));
      const markdown = SMOKE_CONCLUSIONS['s3a-flight']!;
      h.llm.release(final(markdown));
      await vi.waitFor(() => expect(h.resultOf('flight')).toBeDefined());
      const spoken = h.resultOf('flight')!;
      expect(spoken).not.toMatch(MARKUP);
      expect(spoken).toContain('08:30：10:40');
      expect(h.ctx.brain.observe(task.id)?.result).toContain('| 起飞 |'); // 任务台账留原文
      const log = h.ctx.sqlite.db.prepare('SELECT result FROM tool_call_log WHERE tool_call_id = ?').pluck().get('flight') as string;
      expect(log.startsWith(markdown.slice(0, 40))).toBe(true); // 工具日志留原文（含换行等原始格式，按摘要长度截断）
      expect(log).toContain('\n');
      expect(spoken).not.toContain('\n');
    } finally {
      await cleanupHarnesses();
    }
  });
});
