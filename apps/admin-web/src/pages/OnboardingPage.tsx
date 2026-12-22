/**
 * 安装后引导向导（/onboarding）：fixed 全屏覆盖层，左侧步骤栏 + 右侧内容卡 + 卡下按钮行。
 *
 * - `?step=<key>` 记录当前步（刷新 / 整页重载不丢；旧的 `?step=<n>` 仍认，未知 / 越界回落欢迎页），`?restart=1` 表示从设置页重跑（欢迎页标题变化）；
 * - 接入模型分岔：装了账户提供方（ext/account）且可用时，欢迎页后是「接入模型」——推荐用账户接入（提供方代管前台 / 后台模型，
 *   语音模型 / 任务模型两步不出现），或「自己配置（进阶）」（`?track=custom`，接着走语音模型 / 任务模型）；
 *   没装提供方 / 提供方说用不了时没有分岔步，与改造前逐步一致。实际步骤由 onboardingFlowSteps 按分岔算出，
 *   步骤栏 / 步数 / 上一步下一步都按这一组走；步骤栏里接入模型的副标题换成现状（已选进阶 / 已登录 · 名字）；
 * - 步骤定义见 components/onboarding/steps.ts（纯数据），文案由 onboardingSteps(m.onboarding, defs) 按当前语言拼上；
 *   接入模型走 ext/account 的 OnboardingModelsStep 挂点；配置步骤走 ConfigStep（保存后失效体检缓存，步骤栏小图标实时变化）；外观步走 AppearanceStep（设置 › 外观的同一块面板）；
 * - 外观步点选风格 / 配色 = 写配置后整页重载：URL 原样保留，重载后还是这一步；本页不做「首启自动进引导」判定（只在开始页），
 *   所以不会被弹回欢迎页；整页重载（外观步点选 / 桌面壳重载 / 手动刷新）时在 pagehide 记下滚动位置，回来后滚回原处
 *   （store/onboarding 的 sessionStorage 记录，同一步、15 秒内有效；换步时丢掉）；
 * - 完成标记（markDone）只在走到完成页（completesOnboarding）或点「稍后再说」时打；中途关页面 / 外观步重载都不标记，下次首启仍会进引导；
 * - 进入完成页时体检 refetch 一次，让清单反映刚保存的配置。
 */
import { useEffect, useMemo, useRef, type ReactNode } from 'react';
import { Button, Tag } from 'antd';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ConfigStep } from '../components/onboarding/ConfigStep';
import { AccountModelsStep, releaseManagedChoice, useAccountOnboardingBrief, useAccountSession } from '../ext/account';
import { AsrLocalModelCard } from '../components/settings/AsrLocalModelCard';
import { EmbeddingLocalModelCard } from '../components/settings/EmbeddingLocalModelCard';
import { OnboardingShell } from '../components/onboarding/OnboardingShell';
import {
  STEP_QUERY,
  TRACK_QUERY,
  completesOnboarding,
  onboardingFlowSteps,
  onboardingSteps,
  parseStepIndex,
  parseTrack,
  stepAt,
  stepStateFor,
  withStepQuery,
  withTrackQuery,
  type OnboardingStep,
  type OnboardingTrack,
} from '../components/onboarding/steps';
import { AppearanceStep } from '../components/onboarding/steps/AppearanceStep';
import { FinishStep } from '../components/onboarding/steps/FinishStep';
import { PreferencesStep } from '../components/onboarding/steps/PreferencesStep';
import { VoiceModelStep } from '../components/onboarding/steps/VoiceModelStep';
import { WelcomeStep } from '../components/onboarding/steps/WelcomeStep';
import { useSetupChecklist } from '../hooks/useSetupChecklist';
import { useMessages } from '../i18n/messages';
import { clearOnboardingScroll, readOnboardingScroll, rememberOnboardingScroll, useOnboardingState } from '../store/onboarding';
import { FONT_DISPLAY, FONT_UTILITY, TEXT_PRIMARY, TEXT_SECONDARY } from '../theme/tokens';

/**
 * 配置 / 偏好 / 外观步骤的卡内标题行：步骤名 + 必需/可选标签。
 * 「必需」用 antd 预置 red（与就绪清单同口径）：别用 volcano——它与陶土强调色几乎同色，别的配色下像漏了陶土。
 */
function StepHeading({ step }: { step: OnboardingStep }) {
  const m = useMessages();
  return (
    <div className="cpm-onboarding-heading" style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
      <h2 style={{ fontFamily: FONT_DISPLAY, fontSize: 22, fontWeight: 500, margin: 0, color: TEXT_PRIMARY }}>{step.title}</h2>
      {step.optional ? <Tag style={{ margin: 0 }}>{m.common.optional}</Tag> : <Tag color="red" style={{ margin: 0 }}>{m.common.required}</Tag>}
    </div>
  );
}

export default function OnboardingPage() {
  const m = useMessages();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const restart = params.get('restart') === '1';
  const account = useAccountSession();
  const track = parseTrack(params.get(TRACK_QUERY), params.get(STEP_QUERY));
  // 这一次实际走的步骤（按账户是否可用与分岔算）+ 当前语言文案；换语言 / 换分岔时整组重算，步骤栏 / 标题 / 说明即时跟着变
  const defs = useMemo(() => onboardingFlowSteps({ accountAvailable: account.supported, track }), [account.supported, track]);
  // 步骤栏里「接入模型」的副标题换成现状（由账户提供方给：选了进阶 / 已登录各一句；没装提供方时这一步根本不在流程里）
  const modelsBrief = useAccountOnboardingBrief(track);
  const steps = useMemo(
    () => onboardingSteps(m.onboarding, defs).map((def) => (def.kind === 'models' && modelsBrief !== undefined ? { ...def, brief: modelsBrief } : def)),
    [m, defs, modelsBrief],
  );
  const index = parseStepIndex(params.get(STEP_QUERY), steps);
  const step = stepAt(index, steps);
  const lastIndex = steps.length - 1;
  const checklist = useSetupChecklist();
  const markDone = useOnboardingState((state) => state.markDone);
  const rootRef = useRef<HTMLDivElement>(null);
  // refetch 每次渲染是新闭包：用 ref 承接，进入完成页的 effect 只依赖步骤
  const refetchRef = useRef(checklist.refetch);
  refetchRef.current = checklist.refetch;

  const goTo = (next: number): void => {
    clearOnboardingScroll();
    setParams((previous) => withStepQuery(previous, next, steps));
  };
  /** 换分岔并停到某一步（选进阶 → 语音模型步；改回账户 → 留在接入模型）。 */
  const chooseTrack = (nextTrack: OnboardingTrack, key: OnboardingStep['key']): void => {
    clearOnboardingScroll();
    setParams((previous) => withTrackQuery(previous, nextTrack, key, account.supported));
  };
  const next = (): void => goTo(index + 1);
  const prev = (): void => goTo(index - 1);
  const leave = (to: string): void => {
    markDone();
    void navigate(to);
  };

  // 步骤切换：内容滚回顶部；整页重载回来（同一步、15 秒内记过位置）则滚回重载前的位置
  useEffect(() => {
    rootRef.current?.scrollTo({ top: readOnboardingScroll(step.key) ?? 0 });
  }, [step.key]);

  // 整页重载前（外观步点选风格 / 配色、桌面壳切原生玻璃开关、手动刷新）记下当前步的滚动位置：
  // 覆盖层是 fixed 的内部滚动容器，浏览器不会替它恢复；页面内导航（换步 / 离开引导）不触发 pagehide
  useEffect(() => {
    const remember = (): void => rememberOnboardingScroll(step.key, rootRef.current?.scrollTop ?? 0);
    window.addEventListener('pagehide', remember);
    return () => window.removeEventListener('pagehide', remember);
  }, [step.key]);

  // 走到完成页 = 引导完成；同时刷一次体检，清单反映刚保存的配置
  // （依赖只挂 kind：换语言时步骤对象会重算，不能因此重复打标记 / 重复刷新）
  useEffect(() => {
    if (!completesOnboarding({ kind: step.kind })) return;
    refetchRef.current();
    markDone();
  }, [step.kind, markDone]);

  const states = steps.map((def) => stepStateFor(def, checklist.rows));

  const renderStep = (def: OnboardingStep): ReactNode => {
    switch (def.kind) {
      case 'welcome':
        return <WelcomeStep restart={restart} onStart={next} onLater={() => leave('/')} />;
      case 'models':
        return (
          <>
            <StepHeading step={def} />
            <AccountModelsStep step={def} track={track} onNext={next} onSkip={next} onCustom={() => chooseTrack('custom', 'voice')} onUseAccount={() => chooseTrack('account', 'models')} />
          </>
        );
      case 'config':
        return (
          <>
            <StepHeading step={def} />
            {def.key === 'voice' ? (
              <VoiceModelStep step={def} onNext={next} onSkip={next} />
            ) : def.key === 'asr' ? (
              // 语音转写：本机 / 外部两套字段按「转写方式」联动；下方是本机模型卡片（一键启用 + 下载进度）
              <ConfigStep step={def} onNext={next} onSkip={next} enumLabels={m.asr.options} below={<AsrLocalModelCard />} />
            ) : def.key === 'embedding' ? (
              // Embedding：本机 / 外部字段按「Embedding 方式」联动；下方是本机模型卡（模型不自动下载，这里点下载 / 不下载也能用）
              <ConfigStep step={def} onNext={next} onSkip={next} below={<EmbeddingLocalModelCard />} />
            ) : def.key === 'brain' ? (
              // 任务模型（进阶）：保存时若后台选中的是账户代管的来源，一并清空 activeEntryId
              <ConfigStep step={def} onNext={next} onSkip={next} prepareChanges={releaseManagedChoice} />
            ) : (
              <ConfigStep step={def} onNext={next} onSkip={next} />
            )}
          </>
        );
      case 'preferences':
        return (
          <>
            <StepHeading step={def} />
            <PreferencesStep step={def} onNext={next} onSkip={next} />
          </>
        );
      case 'appearance':
        return (
          <>
            <StepHeading step={def} />
            <AppearanceStep step={def} onNext={next} onSkip={next} />
          </>
        );
      case 'finish':
        return <FinishStep summary={checklist} onStart={() => leave('/')} onSettings={() => leave('/settings?g=setup')} />;
    }
  };

  // 欢迎页自带「开始配置 / 稍后再说」，不出通用按钮行
  const footer =
    step.kind === 'welcome' ? undefined : (
      <>
        <Button onClick={prev} disabled={index === 0}>
          {m.common.back}
        </Button>
        <span style={{ flex: 1 }} />
        <span style={{ fontFamily: FONT_UTILITY, fontSize: 12, color: TEXT_SECONDARY }}>{m.onboarding.shell.progress(index, lastIndex)}</span>
      </>
    );

  return (
    <OnboardingShell steps={steps} current={index} states={states} onSelect={goTo} scrollRef={rootRef} onLater={() => leave('/')} footer={footer}>
      {/* key 绑步骤：切步时步骤组件整体重挂（表单草稿、检测结果不串步） */}
      <div key={step.key} className="cpm-onboarding-step" data-step={step.key}>
        {renderStep(step)}
      </div>
    </OnboardingShell>
  );
}
