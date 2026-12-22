// 桌宠界面小件（自原桌宠 renderer/pet/Bubbles.tsx 移植并按 CPM-o Desktop 改造）：状态条、后台任务小标、气泡、通知条、
// 结束 / 静音 / 文本输入按钮、结束二选一小卡、授权 / 提问小卡、「只操作电脑」进度气泡、浏览器退化的页内右键菜单。
// 能接住鼠标的元素都带 data-interactive（穿透路由据此放行，见 gestures.ts）。图标用 @ant-design/icons。

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  ArrowsAltOutlined,
  AudioMutedOutlined,
  AudioOutlined,
  CheckOutlined,
  CloseOutlined,
  EditOutlined,
  InfoCircleOutlined,
  LoadingOutlined,
  PoweroffOutlined,
  QuestionCircleOutlined,
  RightOutlined,
  SafetyCertificateOutlined,
  SendOutlined,
  ShrinkOutlined,
  ThunderboltOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import type { UserPrompt, UserPromptResponse } from '@cpmo/protocol';
import { AI_CONTENT_LABEL, contentLabellingEnabled } from '../components/compliance/contentLabel';
import { openExternalUrl } from '../desktop/bridge';
import { primaryModifierLabel } from '../desktop/platform';
import { cuaDoneText, cuaViewHasContent, type CuaStepLine, type CuaView } from './cua';
import type { PetBubble } from './session';
import type { PetBrowserMenu, PetMenuItem } from './shell';
import type { PetStatus } from './status';

/** 输入法组字中的回车不算提交（中文输入确认候选词时会带一个 Enter）。 */
function isComposingEnter(event: ReactKeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

// ─── 状态条 / 小标 / 通知 ──────────────────────────────────────

export function StatusChip({ status, label, accent }: { status: PetStatus; label: string; accent: string }): JSX.Element {
  return (
    <div className="chip" data-interactive data-pet-menu title="右键打开桌宠菜单" style={{ borderColor: accent }}>
      <span className={`chip-dot chip-dot-${status}`} style={{ background: accent }} />
      {/* AI 身份标签：只在承担境内发行合规义务的发行版出（判断读发行口径），其余发行版只剩状态文字 */}
      {contentLabellingEnabled() ? `${AI_CONTENT_LABEL} · ${label}` : label}
    </div>
  );
}

/** 「后台任务 N」小标（进行中的委派数）。 */
export function TaskBadge({ count, accent }: { count: number; accent: string }): JSX.Element | null {
  if (count <= 0) return null;
  return (
    <div className="task-badge" data-interactive title="后台正在执行的任务" style={{ color: accent }}>
      <ThunderboltOutlined />
      后台任务 {count}
    </div>
  );
}

// 圆球只有一个字幕框。点字幕原位键入，未编辑时仍可右键打开菜单。
export function OrbMessageFrame({ text, activity, error, onSend, onDismiss }: {
  text: string;
  activity: string | undefined;
  error: boolean;
  onSend: ((value: string) => boolean) | undefined;
  onDismiss: (() => void) | undefined;
}): JSX.Element {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const caption = useRef<HTMLSpanElement>(null);
  const canSend = onSend !== undefined;
  useLayoutEffect(() => {
    const node = caption.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [text, editing, activity]);
  useEffect(() => {
    if (!canSend) {
      setEditing(false);
      setDraft('');
    }
  }, [canSend]);
  const activate = onDismiss ?? (onSend ? () => setEditing(true) : undefined);
  const hint = onDismiss ? '点击关闭提示' : onSend ? '点击输入文字' : '';
  return (
    <div className="orb-message-frame" data-interactive data-pet-menu data-error={error}>
      {editing && onSend && !onDismiss ? (
        <input
          autoFocus
          aria-label="输入文字"
          placeholder="输入文字，回车发送"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => setEditing(false)}
          onKeyDown={(event) => {
            if (isComposingEnter(event)) return;
            if (event.key === 'Escape') setEditing(false);
            if (event.key === 'Enter' && draft.trim() && onSend(draft)) {
              setDraft('');
              setEditing(false);
            }
          }}
        />
      ) : (
        <span
          className="orb-caption"
          title={[text, activity, hint, '右键打开桌宠菜单'].filter(Boolean).join(' · ')}
          role={activate ? 'button' : 'status'}
          tabIndex={activate ? 0 : undefined}
          onClick={activate}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') activate?.();
          }}
        >
          {text && <span ref={caption} className="orb-reply">{text}</span>}
          {activity && <span className="orb-activity">{activity}</span>}
        </span>
      )}
    </div>
  );
}

export function NoticeBar({ text, tone, onDismiss }: { text: string; tone: 'info' | 'error'; onDismiss?: () => void }): JSX.Element | null {
  if (!text) return null;
  return (
    <div className={`notice notice-${tone}`} data-interactive role={tone === 'error' ? 'alert' : 'status'}>
      <span className="notice-text">{text}</span>
      {onDismiss && (
        <button className="notice-close" title="关闭提示" onClick={onDismiss}>
          <CloseOutlined />
        </button>
      )}
    </div>
  );
}

// ─── 气泡 ────────────────────────────────────────────────────

export function Bubble({ bubble, onClose }: { bubble: PetBubble | null; onClose?: () => void }): JSX.Element | null {
  if (bubble === null) return null;
  const { role, text, partial, streaming, interrupted } = bubble;
  return (
    <div className={`bubble bubble-${role}${partial ? ' bubble-partial' : ''}`} data-interactive>
      {onClose && (
        <button className="bubble-close" title="关闭气泡" onClick={onClose}>
          <CloseOutlined />
        </button>
      )}
      {role === 'assistant' ? (
        <div className="bubble-text md">
          {/* AI 身份标签：同 StatusChip，只在承担境内发行合规义务的发行版出 */}
          {contentLabellingEnabled() && <strong style={{ display: 'block', fontSize: 11, marginBottom: 4 }}>{AI_CONTENT_LABEL}</strong>}
          <Markdown
            remarkPlugins={[remarkGfm]}
            components={{
              // 链接交给系统浏览器（桌面）/ 新标签（浏览器），不在桌宠窗口内导航
              a: ({ href, children }) => (
                <a
                  href={href}
                  onClick={(event) => {
                    event.preventDefault();
                    if (href) void openExternalUrl(href);
                  }}
                >
                  {children}
                </a>
              ),
            }}
          >
            {text}
          </Markdown>
        </div>
      ) : (
        <div className="bubble-text">{text}</div>
      )}
      {interrupted && <span className="bubble-tag">已打断</span>}
      {streaming && !interrupted && <span className="bubble-caret" />}
    </div>
  );
}

// ─── 「只操作电脑」进度气泡（pet.mode='cua'） ──────────────────

function CuaStepIcon({ status }: { status: CuaStepLine['status'] }): JSX.Element {
  if (status === 'running') return <LoadingOutlined />;
  if (status === 'done') return <CheckOutlined />;
  if (status === 'failed') return <CloseOutlined />;
  return <RightOutlined />;
}

/**
 * 一条指令的进度（不出声，全靠这个气泡）：识别中的临时字（弱化）→ 定稿指令 → 规划中 → 逐步动作（转圈 / ✓ / ✗ + 原因）
 * → 需要补充的问题 / 错误 / 收尾结论。没有内容时不渲染。
 */
export function CuaFeed({ view, onClose }: { view: CuaView; onClose?: () => void }): JSX.Element | null {
  if (!cuaViewHasContent(view)) return null;
  const { partial, command, planning, steps, ask, say, error, done } = view;
  const doneText = error === undefined ? cuaDoneText(view) : undefined;
  return (
    <div className="bubble bubble-assistant cua-feed" data-interactive role="status" aria-live="polite">
      {onClose && (
        <button className="bubble-close" title="关闭气泡" onClick={onClose}>
          <CloseOutlined />
        </button>
      )}
      {command !== undefined && <div className="cua-line cua-command">「{command}」</div>}
      {partial !== undefined && partial !== '' && <div className="cua-line cua-partial">{partial}…</div>}
      {planning && (
        <div className="cua-line cua-step cua-step-running">
          <span className="cua-icon">
            <LoadingOutlined />
          </span>
          <span className="cua-label">规划中…</span>
        </div>
      )}
      {steps.map((step) => (
        <div key={step.step} className={`cua-line cua-step cua-step-${step.status}`}>
          <span className="cua-icon">
            <CuaStepIcon status={step.status} />
          </span>
          <span className="cua-label">
            {step.label}
            {step.status === 'running' ? '…' : step.status === 'skipped' ? '（跳过）' : ''}
            {step.message !== undefined && <span className="cua-reason">{step.message}</span>}
          </span>
        </div>
      ))}
      {say !== undefined && (
        <div className="cua-line cua-say">
          <span className="cua-icon">
            <InfoCircleOutlined />
          </span>
          <span className="cua-label">{say}</span>
        </div>
      )}
      {ask !== undefined && (
        <div className="cua-line cua-ask">
          <span className="cua-icon">
            <QuestionCircleOutlined />
          </span>
          <span className="cua-label">{ask}</span>
        </div>
      )}
      {error !== undefined && (
        <div className="cua-line cua-error">
          <span className="cua-icon">
            <WarningOutlined />
          </span>
          <span className="cua-label">{error}</span>
        </div>
      )}
      {done !== undefined && doneText !== undefined && (
        <div className={`cua-line cua-done${done.ok ? '' : ' cua-done-failed'}`}>
          <span className="cua-icon">{done.ok ? <CheckOutlined /> : <CloseOutlined />}</span>
          <span className="cua-label">{doneText}</span>
        </div>
      )}
    </div>
  );
}

// ─── 操作按钮 ────────────────────────────────────────────────

/** 结束会话按钮（会话中常显）。 */
export function EndButton({ onEnd }: { onEnd: () => void }): JSX.Element {
  return (
    <button className="icon-btn danger" data-interactive title="结束对话" onClick={onEnd}>
      <PoweroffOutlined />
    </button>
  );
}

/** 麦克风开关（图标随静音状态切换）。 */
export function MicButton({ muted, disabled, onToggle }: { muted: boolean; disabled?: boolean; onToggle: () => void }): JSX.Element {
  return (
    <button className={`icon-btn${muted ? ' active' : ''}`} disabled={disabled} data-interactive title={muted ? '取消静音' : '静音麦克风'} onClick={onToggle}>
      {muted ? <AudioMutedOutlined /> : <AudioOutlined />}
    </button>
  );
}

/** 辅助文本输入（文本通道；不占首屏主操作）：单行 + 可放大成黑板式输入。 */
export function TextInput({ disabled, onSend }: { disabled?: boolean; onSend: (text: string) => boolean }): JSX.Element {
  const [open, setOpen] = useState(false);
  const [large, setLarge] = useState(false);
  const [value, setValue] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);
  const areaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (open && !large) inputRef.current?.focus();
    if (open && large) areaRef.current?.focus();
  }, [open, large]);

  const send = (): boolean => {
    if (disabled || !value.trim() || !onSend(value)) return false;
    setValue('');
    return true;
  };

  if (!open) {
    return (
      <button className="text-toggle" disabled={disabled} data-interactive onClick={() => setOpen(true)} title="文本输入">
        <EditOutlined />
      </button>
    );
  }

  if (large) {
    // 放大模式：黑板式覆盖层，盖住角色区给足输入空间。Enter = 换行，⌘/Ctrl+Enter 或点按钮发送。
    // 提示里的修饰键按本机显示（Mac ⌘，Windows / Linux Ctrl；两个都认）。
    const sendKey = `${primaryModifierLabel()}+Enter`;
    return (
      <div className="text-board" data-interactive>
        <div className="text-board-head">
          <EditOutlined />
          <span>文本输入</span>
          <button className="icon-btn" title="收起为单行" onClick={() => setLarge(false)}>
            <ShrinkOutlined />
          </button>
          <button
            className="icon-btn"
            title="关闭输入框"
            onClick={() => {
              setLarge(false);
              setOpen(false);
            }}
          >
            <CloseOutlined />
          </button>
        </div>
        <textarea
          disabled={disabled}
          ref={areaRef}
          value={value}
          placeholder={`输入内容…（Enter 换行，${sendKey} 或点击按钮发送，Esc 收起）`}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') setLarge(false);
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !isComposingEnter(event)) {
              event.preventDefault();
              if (send()) setLarge(false);
            }
          }}
        />
        <div className="text-board-bar">
          <span className="text-input-count">{value.length} 字 · {sendKey} 发送</span>
          <button
            className="btn btn-primary btn-icon"
            onClick={() => {
              if (send()) setLarge(false);
            }}
            disabled={disabled || !value.trim()}
          >
            <SendOutlined />
            发送
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="text-input" data-interactive>
      <input
        disabled={disabled}
        ref={inputRef}
        value={value}
        placeholder="输入文本…"
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') setOpen(false);
          if (event.key === 'Enter' && !isComposingEnter(event)) {
            event.preventDefault();
            if (send()) setOpen(false);
          }
        }}
      />
      <button type="button" className="icon-btn" title="放大输入框" onClick={() => setLarge(true)}>
        <ArrowsAltOutlined />
      </button>
      <button
        type="button"
        className="btn btn-primary btn-sm btn-icon"
        disabled={disabled || !value.trim()}
        onClick={() => {
          if (send()) setOpen(false);
        }}
      >
        <SendOutlined />
        发送
      </button>
      <button type="button" className="icon-btn" title="收起输入框（Esc）" onClick={() => setOpen(false)}>
        <CloseOutlined />
      </button>
    </div>
  );
}

// ─── 结束二选一 ──────────────────────────────────────────────

/** 结束会话时后台还有任务在跑：让后台做完 / 停止任务（与对话页结束弹窗同语义）。 */
export function EndChoiceCard({
  summaries,
  hint,
  busy,
  onKeep,
  onStop,
  onCancel,
}: {
  /** 进行中任务的摘要。 */
  summaries: string[];
  /** 附加说明（如「切换角色需要先结束当前会话」）。 */
  hint?: string;
  busy: boolean;
  onKeep: () => void;
  onStop: () => void;
  onCancel: () => void;
}): JSX.Element {
  return (
    <div className="pet-card end-choice" data-interactive role="dialog" aria-label="结束对话">
      <div className="pet-card-head">
        <PoweroffOutlined />
        <span>结束这次会话？</span>
      </div>
      {hint && <div className="pet-card-caption">{hint}</div>}
      <div className="pet-card-body">
        还有 <b>{summaries.length} 个后台任务</b> 在跑
        {summaries.length > 0 && <span className="pet-card-caption">：{summaries.join('；')}</span>}
      </div>
      <div className="end-choice-actions">
        <button className="btn btn-primary" disabled={busy} onClick={onKeep} title="任务继续在后台跑，做完的结果放进「成果」和「任务」">
          让后台做完
        </button>
        <button className="btn btn-danger" disabled={busy} onClick={onStop} title="立刻中断推理和工具执行">
          停止任务
        </button>
        <button className="btn btn-ghost" disabled={busy} onClick={onCancel}>
          取消
        </button>
      </div>
    </div>
  );
}

// ─── 授权 / 提问小卡 ─────────────────────────────────────────

function useCountdown(expiresAt: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);
  return Math.max(0, Math.ceil((expiresAt - now) / 1000));
}

/**
 * 队首授权 / 提问（store/prompts 队列；回应走 POST /prompts/:id/respond）：
 * authorize → 允许（一次）/ 拒绝；question → 单行输入提交（有选项时上方给小按钮：单选点了即提交，多选点选后随输入一起提交）。
 * 倒计时归零后服务端按超时关闭（prompt.closed 会出队），这里 2 秒后兜底出队防残留。
 */
export function PromptMiniCard({
  prompt,
  total,
  onRespond,
  onExpire,
}: {
  prompt: UserPrompt;
  total: number;
  onRespond: (id: string, response: UserPromptResponse) => void;
  onExpire: (id: string) => void;
}): JSX.Element {
  const seconds = useCountdown(prompt.expiresAt);
  const [selected, setSelected] = useState<string[]>([]);
  const [free, setFree] = useState('');
  useEffect(() => {
    setSelected([]);
    setFree('');
  }, [prompt.id]);
  useEffect(() => {
    if (seconds > 0) return undefined;
    const timer = window.setTimeout(() => onExpire(prompt.id), 2_000);
    return () => window.clearTimeout(timer);
  }, [seconds, prompt.id, onExpire]);

  const head = (
    <div className="pet-card-head">
      {prompt.kind === 'authorize' ? <SafetyCertificateOutlined /> : <QuestionCircleOutlined />}
      <span>{prompt.kind === 'authorize' ? '后台请求授权' : '后台想问你一下'}</span>
      {total > 1 && <span className="pet-card-count">1 / {total}</span>}
      <span className="pet-card-timer" title={prompt.kind === 'authorize' ? '超时按拒绝' : '不答按默认'}>
        {seconds}s
      </span>
    </div>
  );

  if (prompt.kind === 'authorize') {
    return (
      <div className="pet-card prompt-card prompt-auth" data-interactive role="dialog" aria-label="后台请求授权">
        {head}
        {prompt.notice !== undefined && prompt.notice !== '' && (
          <div className="prompt-notice" role="alert">
            <WarningOutlined />
            <span>{prompt.notice}</span>
          </div>
        )}
        <div className="pet-card-body">{prompt.action}</div>
        {prompt.reason !== '' && <div className="pet-card-caption">{prompt.reason}</div>}
        <div className="pet-card-actions">
          <button className="btn btn-ghost" onClick={() => onRespond(prompt.id, { decision: 'deny' })}>
            拒绝
          </button>
          <button className="btn btn-primary" onClick={() => onRespond(prompt.id, { decision: 'once' })}>
            允许
          </button>
        </div>
      </div>
    );
  }

  const submit = (): void => {
    const text = free.trim();
    if (selected.length === 0 && text === '') return;
    onRespond(prompt.id, { values: selected, freeText: text });
  };
  const pick = (value: string): void => {
    if (!prompt.multiple) {
      onRespond(prompt.id, { values: [value], freeText: free.trim() });
      return;
    }
    setSelected((list) => (list.includes(value) ? list.filter((item) => item !== value) : [...list, value]));
  };
  const showInput = prompt.allowFreeText || prompt.options.length === 0 || prompt.multiple;
  return (
    <div className="pet-card prompt-card prompt-ask" data-interactive role="dialog" aria-label="后台想问你一下">
      {head}
      <div className="pet-card-body">{prompt.question}</div>
      {prompt.options.length > 0 && (
        <div className="prompt-options">
          {prompt.options.map((option) => (
            <button
              key={option.value}
              className={`prompt-option${selected.includes(option.value) ? ' on' : ''}`}
              title={option.hint}
              onClick={() => pick(option.value)}
            >
              {selected.includes(option.value) && <CheckOutlined />}
              {option.label}
            </button>
          ))}
        </div>
      )}
      {showInput && (
        <div className="prompt-input">
          {(prompt.allowFreeText || prompt.options.length === 0) && (
            <input
              value={free}
              placeholder={prompt.options.length > 0 ? '或者自己写一句' : '输入回答…'}
              onChange={(event) => setFree(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !isComposingEnter(event)) {
                  event.preventDefault();
                  submit();
                }
              }}
            />
          )}
          <button className="btn btn-primary btn-sm btn-icon" disabled={selected.length === 0 && free.trim() === ''} onClick={submit}>
            <SendOutlined />
            提交
          </button>
        </div>
      )}
    </div>
  );
}

// ─── 浏览器退化：页内右键菜单 ──────────────────────────────────

function MenuItems({ items, onPick, depth }: { items: PetMenuItem[]; onPick: (id: string) => void; depth: number }): JSX.Element {
  const [expanded, setExpanded] = useState<string | null>(null);
  return (
    <>
      {items.map((item, index) => {
        if (item.kind === 'separator') return <div key={`sep-${index}`} className="pet-menu-sep" role="separator" />;
        if (item.kind === 'submenu') {
          const open = expanded === item.label;
          return (
            <div key={`sub-${item.label}`} className="pet-menu-group">
              <button className="pet-menu-item" role="menuitem" aria-expanded={open} onClick={() => setExpanded(open ? null : item.label)}>
                <span className="pet-menu-label">{item.label}</span>
                <RightOutlined className={`pet-menu-arrow${open ? ' open' : ''}`} />
              </button>
              {open && (
                <div className="pet-menu-sub">
                  <MenuItems items={item.items} onPick={onPick} depth={depth + 1} />
                </div>
              )}
            </div>
          );
        }
        return (
          <button
            key={item.id}
            className="pet-menu-item"
            role={item.type === 'radio' ? 'menuitemradio' : item.type === 'checkbox' ? 'menuitemcheckbox' : 'menuitem'}
            aria-checked={item.type !== undefined ? item.checked === true : undefined}
            disabled={!item.enabled}
            data-menu-id={item.id}
            onClick={() => onPick(item.id)}
          >
            <span className="pet-menu-check">{item.checked === true ? <CheckOutlined /> : null}</span>
            <span className="pet-menu-label">{item.label}</span>
          </button>
        );
      })}
    </>
  );
}

/** 页内菜单（没有桌面壳时的右键菜单；同一组 id，点选经 shell.pickBrowserMenu 分发）。 */
export function BrowserMenu({ menu, onPick, onClose }: { menu: PetBrowserMenu; onPick: (id: string) => void; onClose: () => void }): JSX.Element {
  const ref = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState({ left: menu.x, top: menu.y });
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    const left = Math.max(4, Math.min(menu.x, window.innerWidth - rect.width - 4));
    const top = Math.max(4, Math.min(menu.y, window.innerHeight - rect.height - 4));
    setPosition({ left, top });
  }, [menu]);
  useEffect(() => {
    const onDown = (event: MouseEvent): void => {
      if (!ref.current?.contains(event.target as Node)) onClose();
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose]);
  return (
    <div className="pet-menu" ref={ref} role="menu" data-interactive style={{ left: position.left, top: position.top }}>
      <MenuItems
        items={menu.items}
        depth={0}
        onPick={(id) => {
          onClose();
          onPick(id);
        }}
      />
    </div>
  );
}
