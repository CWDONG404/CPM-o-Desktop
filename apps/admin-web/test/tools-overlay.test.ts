/**
 * 工具描述覆盖层校验（src/i18n/tools）：en 与原文表键集合一致、译文非空、无中文残留；
 * 再验 localizeToolDescription 的四条语义——原文语言原样、对上原文才换、现算尾巴原样接、对不上一律回原文。
 * 「对不上回原文」是本层的安全阀：上游改了提示词或用户覆盖过工具提示词时，界面显示服务端那一份而不是过期译文。
 * 「不夹带运维黑话 / 团队内部称呼」那条判据要在正则里逐条写出被禁的词，写进来反而把名单带了出去，
 * 所以它单独放在一个分发时不随包的用例里；本文件只管键集合、译文质量与上面四条语义。
 */
import { describe, expect, it } from 'vitest';
import { localizeToolDescription } from '../src/i18n/tools';
import { en } from '../src/i18n/tools/en';
import { TOOL_SOURCES } from '../src/i18n/tools/sources';

const CJK = /[一-鿿]/;
/**
 * 英文译文里有意保留的中文字面量：语音转写里的口语说法（模型据此认档位）、find_tools 的中文关键词示例、
 * 以及任务流里那个原样出现的标记。它们是「被引用的原文」，译了反而对不上用户真看到的东西。
 */
const KEPT_LITERALS = ['克劳德扣的', '克劳德', '扣得克斯', '寇德克斯', '格罗克', '深度求索', '日历', '【画布事件】'];

function withoutKeptLiterals(text: string): string {
  return KEPT_LITERALS.reduce((acc, literal) => acc.split(literal).join(''), text);
}

const FOREGROUND_CALCULATE = TOOL_SOURCES['foreground.calculate']!.text;
const BACKGROUND_CALCULATE = TOOL_SOURCES['background.calculate']!.text;
const RUN_AGENT = TOOL_SOURCES['background.run_agent']!;

describe('工具描述覆盖层 · 数据', () => {
  it('原文表收录了前后台内建工具，同名工具两份原文各不相同', () => {
    expect(Object.keys(TOOL_SOURCES).length).toBeGreaterThanOrEqual(40);
    for (const key of ['foreground.calculate', 'foreground.web_search', 'background.shell', 'background.run_agent', 'background.ask_user']) {
      expect(TOOL_SOURCES[key]?.text.trim() !== '', key).toBe(true);
    }
    expect(FOREGROUND_CALCULATE).not.toBe(BACKGROUND_CALCULATE);
    expect(TOOL_SOURCES['foreground.map_search']?.text).not.toBe(TOOL_SOURCES['background.map_search']?.text);
  });

  it('en 覆盖全部原文键、没有多余键、译文非空', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(TOOL_SOURCES).sort());
    for (const [key, text] of Object.entries(en)) expect(text.trim() !== '', key).toBe(true);
  });

  it('en 没有中文残留（口语说法等被引用的字面量除外）', () => {
    for (const [key, text] of Object.entries(en)) {
      expect(CJK.test(withoutKeptLiterals(text)), `${key}: ${text.slice(0, 120)}`).toBe(false);
    }
  });

  it('现算尾巴的条目只记静态前缀（run_agent 的可用档位、show_canvas 的收藏模板不进表）', () => {
    expect(RUN_AGENT.runtimeTail).toBe(true);
    expect(RUN_AGENT.text).not.toContain('可用档位：');
    expect(TOOL_SOURCES['background.show_canvas']?.runtimeTail).toBe(true);
    expect(TOOL_SOURCES['background.show_canvas']?.text).not.toContain('已收藏模板');
  });
});

describe('localizeToolDescription', () => {
  it('原文语言原样返回', () => {
    expect(localizeToolDescription('zh-CN', 'calculate', FOREGROUND_CALCULATE)).toBe(FOREGROUND_CALCULATE);
  });

  it('对上原文才换成译文；同名工具按原文选中对应那一面', () => {
    expect(localizeToolDescription('en', 'calculate', FOREGROUND_CALCULATE)).toBe(en['foreground.calculate']);
    expect(localizeToolDescription('en', 'calculate', BACKGROUND_CALCULATE)).toBe(en['background.calculate']);
    expect(localizeToolDescription('en', 'calculate', FOREGROUND_CALCULATE)).not.toMatch(CJK);
  });

  it('原文被改写（上游改提示词 / 用户覆盖）就回落服务端原文，不拿过期译文冒充', () => {
    const edited = `${FOREGROUND_CALCULATE}（本机改过一句）`;
    expect(localizeToolDescription('en', 'calculate', edited)).toBe(edited);
    expect(localizeToolDescription('en', 'calculate', '只算加减法。')).toBe('只算加减法。');
  });

  it('现算的尾巴空一格原样接在译文后面', () => {
    const tail = '可用档位：claude（默认）=Claude Code·ACP（审批可透传、可向用户提问）。';
    const served = `${RUN_AGENT.text}${tail}`;
    expect(localizeToolDescription('en', 'run_agent', served)).toBe(`${en['background.run_agent']!} ${tail}`);
  });

  it('没收录的工具（热注册 / MCP）原样返回', () => {
    expect(localizeToolDescription('en', 'echo_demo', '回显输入。')).toBe('回显输入。');
    expect(localizeToolDescription('en', 'calculate', '')).toBe('');
  });

  it('只备了 en 时，其它语言先回落英文而不是留中文', () => {
    expect(localizeToolDescription('ja', 'calculate', FOREGROUND_CALCULATE)).toBe(en['foreground.calculate']);
  });
});
