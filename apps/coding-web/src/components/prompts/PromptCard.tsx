/**
 * 授权卡 / 提问卡（中间语音区底部、右侧会话里「正在进行」那一格内嵌同款）。
 * - 授权：头部「<agent 标> Claude Code 想运行命令」+ 会话 / 工作区；正文是命令（等宽块，长了折叠）或文件路径；
 *   风险档标签；允许 · 本会话都允许 · 拒绝；底部一条细进度条倒计时（到时服务端按拒绝），低 / 中风险另说一句可以口头答。
 *   拆解规则见 promptView.ts；不是子智能体审批的（brain 自己的高风险工具）退回显示原文 + 原因。
 * - 提问：「<agent> 在问你」+ 问题 / 选项 / 自由输入 / 发给它 · 让它自己定；也可以在语音里直接说出答案。
 * 同一时刻只出一张，排队的显示「还有 N 个」。回应走 store.respond。文案见 coding.prompt。
 */
import { useEffect, useState } from 'react';
import { Button, Checkbox, Input, Radio } from 'antd';
import { QuestionCircleOutlined, SafetyCertificateOutlined, WarningOutlined } from '@ant-design/icons';
import { usePrompts, type UserPrompt } from '../../store/prompts';
import { useCoding } from '../../store/coding';
import { useMessages } from '../../i18n/messages';
import { AgentMark } from '../coding/AgentMark';
import { authorizeView, questionView } from './promptView';

/** 正文超过这么多字 / 行就先折叠。 */
const BODY_FOLD_CHARS = 240;
const BODY_FOLD_LINES = 5;

function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

export interface PromptCardProps {
  prompt: UserPrompt;
  /** 排在它后面的还有几张（>0 时底部显示「还有 N 个」）。 */
  more?: number;
  /** 内嵌在会话里（头部不再重复 agent 标和会话名）。 */
  inline?: boolean;
}

/** 卡片对应的 coding 会话 + agent 展示名。 */
function usePromptOwner(prompt: UserPrompt, profile: string | undefined) {
  const session = useCoding((state) => {
    const id = state.taskSessions[prompt.taskId];
    return id !== undefined ? state.sessions.find((item) => item.id === id) : undefined;
  });
  const profiles = useCoding((state) => state.front?.profiles);
  const name = profile ?? session?.profile;
  const label =
    name === undefined ? undefined : session?.profile === name ? session.profileLabel : (profiles?.find((item) => item.name === name)?.label ?? name);
  return { session, profile: name, label };
}

export function PromptCard({ prompt, more = 0, inline = false }: PromptCardProps) {
  const messages = useMessages();
  const words = messages.coding.prompt;
  const remove = usePrompts((state) => state.remove);
  const now = useNow();
  const seconds = Math.max(0, Math.ceil((prompt.expiresAt - now) / 1000));
  const span = Math.max(1, prompt.expiresAt - prompt.createdAt);
  const left = Math.min(1, Math.max(0, (prompt.expiresAt - now) / span));

  // 本地倒计时归零：服务端同步超时关闭（prompt.closed 会出队）；这里兜底出队防残留
  useEffect(() => {
    if (seconds > 0) return;
    const timer = window.setTimeout(() => remove(prompt.id), 2_000);
    return () => window.clearTimeout(timer);
  }, [seconds, prompt.id, remove]);

  const isAuth = prompt.kind === 'authorize';
  const view = prompt.kind === 'authorize' ? authorizeView(prompt) : undefined;
  const asked = prompt.kind === 'question' ? questionView(prompt.question) : undefined;
  const owner = usePromptOwner(prompt, view?.profile ?? asked?.profile);
  const agentName = owner.label;

  const title =
    view !== undefined
      ? agentName !== undefined && view.profile !== undefined
        ? words.wants(agentName, words.verb[view.kind])
        : words.genericAuth
      : agentName !== undefined
        ? words.asks(agentName)
        : words.genericAsk;
  const where = !inline && owner.session !== undefined ? [owner.session.workspaceName, owner.session.title].filter((part) => part !== undefined && part !== '').join(' · ') : '';
  const risk = isAuth && prompt.kind === 'authorize' ? prompt.risk : undefined;

  return (
    <div
      role="dialog"
      aria-label={title}
      className={`cpm-pcard ${isAuth ? 'is-auth' : 'is-ask'}${inline ? ' is-inline' : ''}`}
      data-risk={risk}
    >
      <div className="cpm-pcard-head">
        {!inline && owner.profile !== undefined ? (
          <AgentMark profile={owner.profile} {...(agentName !== undefined ? { label: agentName } : {})} size={28} />
        ) : (
          <span className="cpm-pcard-icon" aria-hidden>
            {isAuth ? <SafetyCertificateOutlined /> : <QuestionCircleOutlined />}
          </span>
        )}
        <div className="cpm-pcard-titles">
          <div className="cpm-pcard-title" {...(view?.tool !== undefined ? { title: view.tool } : {})}>
            {title}
          </div>
          {where !== '' && <div className="cpm-pcard-where">{where}</div>}
        </div>
        {risk !== undefined && <span className={`cpm-pcard-risk is-${risk}`}>{words.risk[risk]}</span>}
      </div>

      {prompt.kind === 'authorize' && view !== undefined ? (
        <>
          {/* 突出提示（「越出工作区：…」等）整行显示，不截断 */}
          {prompt.notice !== undefined && prompt.notice !== '' && (
            <div className="cpm-pcard-notice" role="alert">
              <WarningOutlined />
              <span>{prompt.notice}</span>
            </div>
          )}
          {view.body !== '' && <PromptBody text={view.body} command={view.isCommand} words={words} />}
          {view.profile === undefined && prompt.reason !== '' && <div className="cpm-pcard-reason">{prompt.reason}</div>}
          <div className="cpm-pcard-actions">
            <AuthorizeButtons id={prompt.id} words={words} />
          </div>
        </>
      ) : prompt.kind === 'question' && asked !== undefined ? (
        <QuestionBody prompt={prompt} text={asked.text} words={words} />
      ) : null}

      <div className="cpm-pcard-foot">
        <div className="cpm-pcard-timer" aria-hidden>
          <i style={{ transform: `scaleX(${left})` }} />
        </div>
        <div className="cpm-pcard-foot-line">
          <span>{isAuth ? words.expireDeny(seconds) : words.expireDefault(seconds)}</span>
          {isAuth && risk !== undefined && <span className={risk === 'high' ? 'is-strong' : undefined}>{risk === 'high' ? messages.coding.promptRisk.screenOnly : messages.coding.promptRisk.voiceOk}</span>}
          {!isAuth && <span>{words.answerHint}</span>}
          {more > 0 && <span className="cpm-pcard-more">{words.more(more)}</span>}
        </div>
      </div>
    </div>
  );
}

type PromptWords = ReturnType<typeof useMessages>['coding']['prompt'];

function PromptBody({ text, command, words }: { text: string; command: boolean; words: PromptWords }) {
  const long = text.length > BODY_FOLD_CHARS || text.split('\n').length > BODY_FOLD_LINES;
  const [open, setOpen] = useState(false);
  return (
    <div className={`cpm-pcard-body${command ? ' is-command' : ''}${long && !open ? ' is-folded' : ''}`}>
      <pre>{text}</pre>
      {long && (
        <button type="button" className="cpm-pcard-fold" onClick={() => setOpen((value) => !value)}>
          {open ? words.collapse : words.expand}
        </button>
      )}
    </div>
  );
}

function AuthorizeButtons({ id, words }: { id: string; words: PromptWords }) {
  const respond = usePrompts((state) => state.respond);
  return (
    <>
      <Button type="primary" autoInsertSpace={false} onClick={() => void respond(id, { decision: 'once' })}>
        {words.allow}
      </Button>
      <Button onClick={() => void respond(id, { decision: 'session' })}>{words.allowSession}</Button>
      <span className="cpm-pcard-spacer" />
      <Button danger autoInsertSpace={false} onClick={() => void respond(id, { decision: 'deny' })}>
        {words.deny}
      </Button>
    </>
  );
}

function QuestionBody({ prompt, text, words }: { prompt: Extract<UserPrompt, { kind: 'question' }>; text: string; words: PromptWords }) {
  const respond = usePrompts((state) => state.respond);
  const [selected, setSelected] = useState<string[]>([]);
  const [free, setFree] = useState('');
  const submit = (): void => void respond(prompt.id, { values: selected, freeText: free.trim() });
  return (
    <>
      <div className="cpm-pcard-question">{text}</div>
      {prompt.options.length > 0 &&
        (prompt.multiple ? (
          <Checkbox.Group
            className="cpm-pcard-options"
            value={selected}
            onChange={(values) => setSelected(values as string[])}
            options={prompt.options.map((option) => ({ value: option.value, label: option.hint !== undefined ? `${option.label}（${option.hint}）` : option.label }))}
          />
        ) : (
          <Radio.Group className="cpm-pcard-options" value={selected[0]} onChange={(event) => setSelected([String(event.target.value)])}>
            {prompt.options.map((option) => (
              <Radio key={option.value} value={option.value}>
                {option.label}
                {option.hint !== undefined && <span className="cpm-pcard-option-hint">{option.hint}</span>}
              </Radio>
            ))}
          </Radio.Group>
        ))}
      {prompt.multiple && prompt.options.length > 0 && <div className="cpm-pcard-reason">{words.multiple}</div>}
      {prompt.allowFreeText && <Input placeholder={words.freeText} value={free} onChange={(event) => setFree(event.target.value)} onPressEnter={submit} />}
      <div className="cpm-pcard-actions">
        <Button type="primary" disabled={selected.length === 0 && free.trim() === ''} onClick={submit}>
          {words.submit}
        </Button>
        <Button onClick={() => void respond(prompt.id, { defer: true })}>{words.defer}</Button>
      </div>
    </>
  );
}
