/**
 * 引导向导步骤定义（纯数据）：顺序、必需/可选标记、与就绪清单体检 key 的对齐、接入模型分岔（三种实际步骤组）、
 * `?step=` 解析（步骤 key + 改造前 8 步的整数下标，越界回落；不在当前组里的就近落位）与写回（withStepQuery / withTrackQuery）、
 * `?track=` 解析、完成判定、按 precheckKey(s) 取状态（多项取最差）；
 * 文案由 onboardingSteps(m.onboarding) 按语言拼上（zh-CN / en 各验一遍）。
 * node 环境，不 import React 组件。
 */
import { describe, expect, it } from 'vitest';
import {
  CUSTOM_BRANCH_KEYS,
  LEGACY_STEP_ORDER,
  ONBOARDING_STEPS,
  ONBOARDING_STEP_COUNT,
  REQUIRED_STEP_KEYS,
  STEP_QUERY,
  TRACK_QUERY,
  completesOnboarding,
  onboardingFlowSteps,
  onboardingSteps,
  parseStepIndex,
  parseTrack,
  stepKeyOf,
  stepAt,
  stepIndexOf,
  stepQueryValue,
  stepStateFor,
  withStepQuery,
  withTrackQuery,
  type OnboardingFlow,
  type OnboardingStepKey,
} from '../src/components/onboarding/steps';
import { SETUP_ESSENTIALS } from '../src/components/setup/setupModel';
import { en } from '../src/i18n/messages/en';
import { zhCN } from '../src/i18n/messages/zh-CN';

const ORDER: OnboardingStepKey[] = ['welcome', 'models', 'voice', 'brain', 'asr', 'embedding', 'preferences', 'appearance', 'finish'];
/** 改造前的 8 步（= 后端没有账户提供方时的实际步骤）。 */
const LEGACY: OnboardingStepKey[] = ['welcome', 'voice', 'brain', 'asr', 'embedding', 'preferences', 'appearance', 'finish'];
/** 走账户接入（缺省）：没有语音模型 / 任务模型两步。 */
const ACCOUNT_FLOW: OnboardingStepKey[] = ['welcome', 'models', 'asr', 'embedding', 'preferences', 'appearance', 'finish'];

const keysOf = (flow: OnboardingFlow): OnboardingStepKey[] => onboardingFlowSteps(flow).map((step) => step.key);

describe('引导步骤定义', () => {
  it('全量顺序：欢迎 → 接入模型 → 语音模型 → 任务模型 → 语音转写 → Embedding → 偏好 → 外观与配色 → 完成', () => {
    expect(ONBOARDING_STEPS.map((step) => step.key)).toEqual(ORDER);
    expect(ONBOARDING_STEP_COUNT).toBe(ORDER.length);
    expect(ONBOARDING_STEPS[0]?.kind).toBe('welcome');
    expect(ONBOARDING_STEPS.at(-1)?.kind).toBe('finish');
    ORDER.forEach((key, index) => expect(stepIndexOf(key)).toBe(index));
    // 外观步紧跟偏好、在完成页之前；形态自成一类（不走 ConfigForm）
    expect(stepIndexOf('appearance')).toBe(stepIndexOf('preferences') + 1);
    expect(stepIndexOf('appearance')).toBe(stepIndexOf('finish') - 1);
    expect(stepAt(stepIndexOf('appearance'))).toEqual({ key: 'appearance', kind: 'appearance', optional: true });
    // 接入模型紧跟欢迎页；语音模型 / 任务模型是它的进阶分支
    expect(stepAt(1)).toMatchObject({ key: 'models', kind: 'models' });
    expect(CUSTOM_BRANCH_KEYS).toEqual(['voice', 'brain']);
    expect(LEGACY_STEP_ORDER).toEqual(LEGACY);
  });

  it('三种实际步骤组：没有账户提供方 = 改造前逐步一致；有账户 + 登录（缺省）= 不出语音 / 任务模型两步；有账户 + 进阶 = 全量', () => {
    expect(keysOf({ accountAvailable: false, track: 'account' })).toEqual(LEGACY);
    expect(keysOf({ accountAvailable: false, track: 'custom' })).toEqual(LEGACY);
    expect(keysOf({ accountAvailable: true, track: 'account' })).toEqual(ACCOUNT_FLOW);
    expect(keysOf({ accountAvailable: true, track: 'custom' })).toEqual(ORDER);
    // 进阶分岔 = 原流程在欢迎页后插一步「接入模型」，其余逐步一致
    expect(keysOf({ accountAvailable: true, track: 'custom' }).filter((key) => key !== 'models')).toEqual(LEGACY);
  });

  it('必需 / 可选：接入模型、语音模型、任务模型必需，其余（含说明页）可跳过；每组都有必需项', () => {
    expect(REQUIRED_STEP_KEYS).toEqual(['models', 'voice', 'brain']);
    for (const step of ONBOARDING_STEPS) {
      expect(step.optional).toBe(!REQUIRED_STEP_KEYS.includes(step.key));
    }
    for (const flow of [{ accountAvailable: false, track: 'account' }, { accountAvailable: true, track: 'account' }, { accountAvailable: true, track: 'custom' }] as const) {
      expect(onboardingFlowSteps(flow).some((step) => !step.optional), JSON.stringify(flow)).toBe(true);
    }
  });

  it('配置步骤带 namespace + 非空 only，precheckKey 与就绪清单体检 key 对齐；接入模型看语音 + 任务两项必需体检；说明页与外观步皆无', () => {
    const essentials = new Map(SETUP_ESSENTIALS.map((essential) => [essential.key, essential]));
    for (const step of ONBOARDING_STEPS) {
      if (step.kind === 'config' || step.kind === 'preferences') {
        expect(step.namespace, step.key).toBeTruthy();
        expect(step.only?.length ?? 0, step.key).toBeGreaterThan(0);
        expect(step.precheckKey, step.key).toBeDefined();
        expect(essentials.has(step.precheckKey ?? ''), step.key).toBe(true);
        // 必需步骤对应的体检项在清单里也必须是必需项（两边口径一致）
        expect(essentials.get(step.precheckKey ?? '')?.required, step.key).toBe(!step.optional);
      } else if (step.kind === 'models') {
        expect(step.namespace).toBeUndefined();
        expect(step.only).toBeUndefined();
        expect(step.precheckKeys).toEqual(['o5-adapter', 'brain']);
        // 两项都是清单里的必需项，且恰好是两条进阶分支各自的体检项
        for (const key of step.precheckKeys ?? []) expect(essentials.get(key)?.required, key).toBe(true);
        expect(CUSTOM_BRANCH_KEYS.map((key) => stepAt(stepIndexOf(key)).precheckKey)).toEqual(step.precheckKeys);
      } else {
        expect(step.namespace).toBeUndefined();
        expect(step.only).toBeUndefined();
        expect(step.precheckKey).toBeUndefined();
        expect(step.precheckKeys).toBeUndefined();
      }
    }
  });

  it('每步暴露的字段', () => {
    expect(stepAt(stepIndexOf('voice'))).toMatchObject({ namespace: 'o5-adapter', only: ['backendWsUrl', 'backendToken', 'dialect', 'ttsPromptAudioPath'], precheckKey: 'o5-adapter', branch: 'custom' });
    expect(stepAt(stepIndexOf('brain'))).toMatchObject({ namespace: 'brain', only: ['endpoint', 'model', 'apiKey'], precheckKey: 'brain', branch: 'custom' });
    expect(stepAt(stepIndexOf('asr'))).toMatchObject({ namespace: 'asr', only: ['enabled', 'provider', 'localModel', 'remoteProvider', 'endpoint', 'model', 'apiKey'], precheckKey: 'asr' });
    expect(stepAt(stepIndexOf('embedding'))).toMatchObject({ namespace: 'search', only: ['embeddingProvider', 'localModel', 'embeddingEndpoint', 'embeddingApiKey', 'embeddingModel'], precheckKey: 'embedding' });
    expect(stepAt(stepIndexOf('preferences'))).toMatchObject({ namespace: 'perception', only: ['kwsEnabled', 'keywords'], precheckKey: 'perception-kws' });
  });

  it('纯数据定义里不带文案（标题 / 副标题 / 说明由文案包提供）', () => {
    for (const step of ONBOARDING_STEPS) {
      expect(step).not.toHaveProperty('title');
      expect(step).not.toHaveProperty('brief');
      expect(step).not.toHaveProperty('intro');
    }
  });

  it('onboardingSteps(zhCN)：顺序 / 纯数据与 ONBOARDING_STEPS 一一对应，文案取 zh-CN 原文，说明页 intro 为空串；传入实际步骤组则按组拼', () => {
    const steps = onboardingSteps(zhCN.onboarding);
    expect(steps.map((step) => step.key)).toEqual(ORDER);
    steps.forEach((step, index) => expect(step).toMatchObject(ONBOARDING_STEPS[index]!));
    expect(steps[stepIndexOf('welcome')]).toMatchObject({ title: '欢迎', brief: '大约 3 分钟', intro: '' });
    expect(steps[stepIndexOf('finish')]).toMatchObject({ title: '完成', brief: '看看现在的就绪情况', intro: '' });
    expect(steps[stepIndexOf('models')]).toMatchObject({ title: '接入模型', brief: '必需 · 登录或自己配置', optional: false });
    expect(steps[stepIndexOf('voice')]).toMatchObject({ title: '语音模型（MiniCPM-o 5.5）', brief: '必需 · 语音会话的对话模型' });
    expect(steps[stepIndexOf('brain')]?.intro).toContain('OpenAI-compatible');
    // 外观步：标题 / 可选副标题；说明写明「随时可在设置 › 外观改」与「关闭液态玻璃更省资源」
    const appearance = steps[stepIndexOf('appearance')]!;
    expect(appearance).toMatchObject({ title: '外观与配色', brief: '可选 · 液态玻璃与配色', optional: true });
    expect(appearance.intro).toContain('「设置 › 外观」');
    expect(appearance.intro).toContain('关闭液态玻璃');
    expect(appearance.intro).toContain('降低 GPU 与电量占用');
    // 接入模型 / 配置 / 偏好 / 外观步骤都有非空说明
    for (const step of steps) {
      if (step.kind === 'models' || step.kind === 'config' || step.kind === 'preferences' || step.kind === 'appearance') expect(step.intro, step.key).not.toBe('');
    }
    const flow = onboardingSteps(zhCN.onboarding, onboardingFlowSteps({ accountAvailable: true, track: 'account' }));
    expect(flow.map((step) => step.key)).toEqual(ACCOUNT_FLOW);
    expect(flow[1]).toMatchObject({ key: 'models', title: '接入模型' });
  });

  it('onboardingSteps(en)：换文案包即换语言，结构不变', () => {
    const steps = onboardingSteps(en.onboarding);
    expect(steps.map((step) => step.key)).toEqual(ORDER);
    expect(steps[stepIndexOf('welcome')]).toMatchObject({ title: 'Welcome', intro: '' });
    expect(steps[stepIndexOf('models')]).toMatchObject({ title: 'Models', optional: false });
    expect(steps[stepIndexOf('voice')]).toMatchObject({ title: 'Voice model (MiniCPM-o 5.5)', namespace: 'o5-adapter', optional: false });
    expect(steps[stepIndexOf('preferences')]?.title).toBe('Preferences');
    // 步骤栏标题列只有 ~113px：英 / 法 / 俄用短名（= 各自设置分组名），不被省略号截断
    expect(steps[stepIndexOf('appearance')]).toMatchObject({ title: 'Appearance', optional: true });
    expect(steps[stepIndexOf('appearance')]?.intro).toContain('Settings › Appearance');
    // 英文包里不该残留中文
    for (const step of steps) {
      expect(`${step.title}${step.brief}${step.intro}`, step.key).not.toMatch(/[一-龥]/);
    }
  });

  it('?step= → key：认 key（大小写 / 首尾空白不敏感）与改造前 8 步的整数下标，其余 null', () => {
    ORDER.forEach((key) => expect(stepKeyOf(key), key).toBe(key));
    expect(stepKeyOf(' Appearance ')).toBe('appearance');
    LEGACY.forEach((key, index) => expect(stepKeyOf(String(index)), key).toBe(key));
    for (const raw of [null, undefined, '', '  ', '8', '-1', '2.5', 'abc', '1e1', '+1', '1e0', 'theme']) expect(stepKeyOf(raw), String(raw)).toBeNull();
  });

  it('?step= 解析（旧链接）：整数按改造前 8 步解释再落到当前组；空 / 非整数 / 越界回落 0', () => {
    const legacy = onboardingFlowSteps({ accountAvailable: false, track: 'account' });
    LEGACY.forEach((key, index) => expect(parseStepIndex(String(index), legacy), key).toBe(index));
    // 全量组里 3 = 改造前的语音转写（现在下标 4）；6 = 外观
    expect(parseStepIndex('3')).toBe(stepIndexOf('asr'));
    expect(parseStepIndex('6')).toBe(stepIndexOf('appearance'));
    expect(parseStepIndex('0')).toBe(0);
    expect(parseStepIndex(null)).toBe(0);
    expect(parseStepIndex(undefined)).toBe(0);
    expect(parseStepIndex('')).toBe(0);
    expect(parseStepIndex('  ')).toBe(0);
    expect(parseStepIndex(String(LEGACY.length))).toBe(0);
    expect(parseStepIndex('-1')).toBe(0);
    expect(parseStepIndex('2.5')).toBe(0);
    expect(parseStepIndex('abc')).toBe(0);
    expect(parseStepIndex('1e1')).toBe(0);
    expect(parseStepIndex('+1')).toBe(0);
    expect(parseStepIndex('1e0')).toBe(0);
  });

  it('?step= 解析（现行）：认步骤 key；不在当前组里就近落位（没有账户的 models → 语音模型，走账户时 voice / brain → 接入模型），未知 key 回落 0', () => {
    ORDER.forEach((key, index) => expect(parseStepIndex(key), key).toBe(index));
    expect(parseStepIndex(' Appearance ')).toBe(stepIndexOf('appearance'));
    expect(parseStepIndex('FINISH')).toBe(stepIndexOf('finish'));
    expect(parseStepIndex('theme')).toBe(0);
    expect(parseStepIndex('appearance2')).toBe(0);
    const legacy = onboardingFlowSteps({ accountAvailable: false, track: 'account' });
    expect(parseStepIndex('models', legacy)).toBe(stepIndexOf('voice', legacy));
    const eaFlow = onboardingFlowSteps({ accountAvailable: true, track: 'account' });
    expect(parseStepIndex('voice', eaFlow)).toBe(stepIndexOf('models', eaFlow));
    expect(parseStepIndex('brain', eaFlow)).toBe(stepIndexOf('models', eaFlow));
    expect(parseStepIndex('asr', eaFlow)).toBe(2);
    // 不在组里、也没有就近落位的（截断的组）→ 欢迎页
    expect(parseStepIndex('appearance', ONBOARDING_STEPS.slice(0, stepIndexOf('appearance')))).toBe(0);
  });

  it('?track= 解析：custom / account 照认（大小写不敏感）；没写时 ?step 落在进阶两步（含旧下标）按进阶，其余走账户', () => {
    expect(TRACK_QUERY).toBe('track');
    expect(parseTrack('custom')).toBe('custom');
    expect(parseTrack(' Custom ')).toBe('custom');
    expect(parseTrack('account', 'voice')).toBe('account');
    expect(parseTrack(null)).toBe('account');
    expect(parseTrack('bogus', 'asr')).toBe('account');
    expect(parseTrack(null, 'voice')).toBe('custom');
    expect(parseTrack(null, 'BRAIN')).toBe('custom');
    expect(parseTrack(null, '1')).toBe('custom');
    expect(parseTrack(null, '2')).toBe('custom');
    expect(parseTrack(null, '3')).toBe('account');
    expect(parseTrack(undefined, 'models')).toBe('account');
  });

  it('写回 URL：欢迎页不带 step，其余写 key；与解析互逆；只改 step、其余参数原样保留；越界夹到两端', () => {
    expect(STEP_QUERY).toBe('step');
    expect(stepQueryValue(0)).toBeNull();
    expect(stepQueryValue(stepIndexOf('appearance'))).toBe('appearance');
    expect(stepQueryValue(ONBOARDING_STEP_COUNT)).toBeNull();
    expect(stepQueryValue(1.5)).toBeNull();
    for (const flow of [{ accountAvailable: false, track: 'account' }, { accountAvailable: true, track: 'account' }, { accountAvailable: true, track: 'custom' }] as const) {
      const steps = onboardingFlowSteps(flow);
      steps.forEach((step, index) => {
        const search = withStepQuery('', index, steps);
        expect(search.get(STEP_QUERY), step.key).toBe(index === 0 ? null : step.key);
        expect(parseStepIndex(search.get(STEP_QUERY), steps), step.key).toBe(index);
      });
    }
    const kept = withStepQuery('?restart=1&track=custom&lang=en&step=3', stepIndexOf('appearance'));
    expect(kept.toString()).toBe('restart=1&track=custom&lang=en&step=appearance');
    expect(withStepQuery(kept, 0).toString()).toBe('restart=1&track=custom&lang=en');
    expect(withStepQuery(new URLSearchParams('step=voice'), 99).get(STEP_QUERY)).toBe('finish');
    expect(withStepQuery('step=voice', -3).has(STEP_QUERY)).toBe(false);
  });

  it('换分岔（withTrackQuery）：进阶写 track=custom 并到语音模型；改回账户删掉 track、停在接入模型；其余参数原样保留', () => {
    const custom = withTrackQuery('restart=1&step=models', 'custom', 'voice');
    expect(custom.toString()).toBe('restart=1&step=voice&track=custom');
    expect(parseTrack(custom.get(TRACK_QUERY), custom.get(STEP_QUERY))).toBe('custom');
    const back = withTrackQuery(custom, 'account', 'models');
    expect(back.toString()).toBe('restart=1&step=models');
    expect(parseTrack(back.get(TRACK_QUERY), back.get(STEP_QUERY))).toBe('account');
    // 走账户时要去进阶两步：就近落在接入模型
    expect(withTrackQuery('', 'account', 'voice').get(STEP_QUERY)).toBe('models');
    // 后端没有账户提供方：分岔不生效，models 就近落到语音模型
    expect(withTrackQuery('', 'account', 'models', false).get(STEP_QUERY)).toBe('voice');
  });

  it('完成判定：只有完成页算完成（外观步点选后整页重载回到外观步，不算完成）', () => {
    expect(ONBOARDING_STEPS.filter((step) => completesOnboarding(step)).map((step) => step.key)).toEqual(['finish']);
    expect(completesOnboarding(stepAt(stepIndexOf('appearance')))).toBe(false);
  });

  it('按「下一步 / 跳过」一路走：每组 URL 依次是各步 key，外观步跳过即到完成页，到这里才算完成', () => {
    const walk = (flow: OnboardingFlow, from: string): string[] => {
      const steps = onboardingFlowSteps(flow);
      let search = new URLSearchParams(from);
      const visited: string[] = [];
      for (;;) {
        const index = parseStepIndex(search.get(STEP_QUERY), steps);
        const step = stepAt(index, steps);
        visited.push(step.key);
        if (completesOnboarding(step)) break;
        // 引导页的 next / skip 都是 goTo(index + 1)
        search = withStepQuery(search, index + 1, steps);
        expect(visited.length).toBeLessThan(20);
      }
      return visited;
    };
    expect(walk({ accountAvailable: false, track: 'account' }, '')).toEqual(LEGACY);
    expect(walk({ accountAvailable: true, track: 'account' }, '')).toEqual(ACCOUNT_FLOW);
    // 在接入模型选进阶：URL 带上 track=custom，从语音模型接着走
    const chosen = withTrackQuery('step=models', 'custom', 'voice');
    expect(walk({ accountAvailable: true, track: parseTrack(chosen.get(TRACK_QUERY)) }, chosen.toString())).toEqual(['voice', 'brain', 'asr', 'embedding', 'preferences', 'appearance', 'finish']);
    const atAppearance = withStepQuery('', stepIndexOf('appearance'));
    expect(atAppearance.toString()).toBe('step=appearance');
    const skipped = withStepQuery(atAppearance, parseStepIndex(atAppearance.get(STEP_QUERY)) + 1);
    expect(stepAt(parseStepIndex(skipped.get(STEP_QUERY))).key).toBe('finish');
    // 完成页再「下一步」也停在完成页（夹住）
    expect(withStepQuery(skipped, parseStepIndex(skipped.get(STEP_QUERY)) + 1).get(STEP_QUERY)).toBe('finish');
  });

  it('stepAt 越界回落欢迎页；传入带文案的步骤组时原样返回该组的元素', () => {
    expect(stepAt(99).key).toBe('welcome');
    expect(stepAt(-1).key).toBe('welcome');
    expect(stepAt(ONBOARDING_STEP_COUNT - 1).key).toBe('finish');
    const steps = onboardingSteps(zhCN.onboarding);
    expect(stepAt(stepIndexOf('brain'), steps)).toBe(steps[stepIndexOf('brain')]);
    expect(stepAt(99, steps)).toBe(steps[0]);
  });

  it('按 precheckKey(s) 取状态：清单行有就取，多项取最差（fail > warn > unknown > off > ok），说明页 / 体检缺项为 undefined', () => {
    const rows = [
      { key: 'o5-adapter', state: 'ok' as const },
      { key: 'brain', state: 'fail' as const },
      { key: 'asr', state: 'off' as const },
      { key: 'perception-kws', state: 'warn' as const },
    ];
    expect(stepStateFor(stepAt(stepIndexOf('voice')), rows)).toBe('ok');
    expect(stepStateFor(stepAt(stepIndexOf('brain')), rows)).toBe('fail');
    expect(stepStateFor(stepAt(stepIndexOf('asr')), rows)).toBe('off');
    expect(stepStateFor(stepAt(stepIndexOf('preferences')), rows)).toBe('warn');
    expect(stepStateFor(stepAt(stepIndexOf('embedding')), rows)).toBeUndefined();
    expect(stepStateFor(stepAt(0), rows)).toBeUndefined();
    expect(stepStateFor(stepAt(stepIndexOf('finish')), rows)).toBeUndefined();
    expect(stepStateFor(stepAt(stepIndexOf('appearance')), rows)).toBeUndefined();
    expect(stepStateFor({ precheckKey: 'brain' }, [])).toBeUndefined();
    // 接入模型 = 语音 + 任务两项取最差：登录账户后前台就绪、后台还差 Key → 仍是 fail；Key 填上 → ok
    const models = stepAt(stepIndexOf('models'));
    expect(stepStateFor(models, rows)).toBe('fail');
    expect(stepStateFor(models, [{ key: 'o5-adapter', state: 'ok' }, { key: 'brain', state: 'ok' }])).toBe('ok');
    expect(stepStateFor(models, [{ key: 'o5-adapter', state: 'warn' }, { key: 'brain', state: 'ok' }])).toBe('warn');
    expect(stepStateFor(models, [{ key: 'o5-adapter', state: 'ok' }])).toBe('ok');
    expect(stepStateFor(models, [{ key: 'brain', state: 'unknown' }, { key: 'o5-adapter', state: 'off' }])).toBe('unknown');
    expect(stepStateFor(models, [])).toBeUndefined();
  });
});
