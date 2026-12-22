/**
 * 授权卡 / 提问卡（会话舱上方弹出、对话页右栏任务卡与任务页内嵌同款）。
 * - 授权：做什么 / 为什么问 / 允许一次 · 本会话都允许 · 拒绝；只认卡片点选（语音不能代替授权），倒计时到服务端按拒绝。
 * - 提问：问题 / 可多选选项 / 自由输入 / 发给后台 · 让它自己定；也可以在语音里直接说出答案（委派路由器判成回答后
 *   经同一个 respond 提交，先到者生效）；倒计时到：有合理默认值的按默认继续，必需条件不编造、任务会请你补充。
 * 头部「index / total」+ 底部「下一个：…」预告——同一时刻只出一张。回应走 store.respond。文案见 chat.promptCard。
 */
import { useEffect, useState } from 'react';
import { Button, Checkbox, Input, Radio, Typography } from 'antd';
import { QuestionCircleOutlined, WarningOutlined } from '@ant-design/icons';
import { usePrompts, type UserPrompt } from '../../store/prompts';
import { useMessages } from '../../i18n/messages';
import { BG_CONTAINER, FONT_UTILITY, STATUS_CRITICAL, STATUS_WARNING, TEXT_PRIMARY, TEXT_SECONDARY } from '../../theme/tokens';

// 浅底只在暗色方案换深底（--cpm-pal-tint-auth/ask-rgb 只在暗色方案有值；浅色方案逐字是原色）
const AUTH_BG = 'rgb(var(--cpm-pal-tint-auth-rgb, 254, 251, 243))';
const AUTH_LINE = '#EBD7A8';
const ASK_BG = 'rgb(var(--cpm-pal-tint-ask-rgb, 243, 248, 252))';
const ASK_LINE = '#BFD6EA';
const ASK_COLOR = '#0072b2';

function useCountdown(expiresAt: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);
  return Math.max(0, Math.ceil((expiresAt - now) / 1000));
}

export interface PromptCardProps {
  prompt: UserPrompt;
  index: number;
  total: number;
  nextPreview?: string;
  /** 浮卡形态（带指向箭头）。 */
  floating?: boolean;
  /** 浮卡箭头在哪条边（指向锚点）：缺省 bottom（卡在锚点上方）；卡挂在锚点下方时用 top。 */
  arrowSide?: 'bottom' | 'top';
}

export function PromptCard({ prompt, index, total, nextPreview, floating = false, arrowSide = 'bottom' }: PromptCardProps) {
  const t = useMessages().chat.promptCard;
  const respond = usePrompts((state) => state.respond);
  const remove = usePrompts((state) => state.remove);
  const seconds = useCountdown(prompt.expiresAt);
  const [selected, setSelected] = useState<string[]>([]);
  const [free, setFree] = useState('');
  const isAuth = prompt.kind === 'authorize';
  const line = isAuth ? AUTH_LINE : ASK_LINE;
  const bg = isAuth ? AUTH_BG : ASK_BG;
  const color = isAuth ? STATUS_WARNING : ASK_COLOR;

  // 本地倒计时归零：服务端同步超时关闭（prompt.closed 会出队）；这里兜底出队防残留
  useEffect(() => {
    if (seconds > 0) return;
    const timer = window.setTimeout(() => remove(prompt.id), 2_000);
    return () => window.clearTimeout(timer);
  }, [seconds, prompt.id, remove]);

  return (
    <div
      role="dialog"
      aria-label={isAuth ? t.authorizeTitle : t.questionTitle}
      className={`cpm-prompt-card ${isAuth ? 'cpm-prompt-auth' : 'cpm-prompt-ask'}${floating ? ' is-floating' : ''}`}
      style={{ position: 'relative', border: `1px solid ${line}`, background: bg, borderRadius: 12, padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 7 }}
    >
      {/* 头部：标题 + 「i / n」恒在一行、不折字（右栏默认 384px 时也是）；倒计时说明能并排就靠右，
          放不下就整段换到第二行、左对齐（弹性占位留在第一行把它推开），自身再长也只在第二行内折行 */}
      <div className="cpm-prompt-head" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 6, rowGap: 2, fontSize: 12, fontWeight: 600, color, lineHeight: '18px' }}>
        <span className="cpm-prompt-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0, maxWidth: '100%' }}>
          {isAuth ? <WarningOutlined /> : <QuestionCircleOutlined />}
          <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>{isAuth ? t.authorizeTitle : t.questionTitle}</span>
        </span>
        {total > 1 && (
          <span
            className="cpm-prompt-counter"
            style={{ flexShrink: 0, whiteSpace: 'nowrap', fontFamily: FONT_UTILITY, fontWeight: 400, fontSize: 11, lineHeight: '16px', color: TEXT_SECONDARY, background: BG_CONTAINER, border: `1px solid ${line}`, borderRadius: 999, padding: '0 7px' }}
          >
            {index} / {total}
          </span>
        )}
        <span aria-hidden style={{ flex: '1 0 0', minWidth: 0 }} />
        <span className="cpm-prompt-countdown" style={{ minWidth: 0, fontFamily: FONT_UTILITY, fontWeight: 400, fontSize: 11, color: TEXT_SECONDARY }}>
          {t.countdown(seconds)} · {isAuth ? t.authorizeTimeout : t.questionTimeout}
        </span>
      </div>
      {prompt.kind === 'authorize' ? (
        <>
          {/* 突出提示（子智能体审批的「越出工作区：…」等）：整行显示在参数摘要之前，不截断 */}
          {prompt.notice !== undefined && prompt.notice !== '' && (
            <div
              className="cpm-prompt-notice"
              role="alert"
              style={{ display: 'flex', gap: 6, alignItems: 'flex-start', fontSize: 12.5, fontWeight: 600, color: STATUS_WARNING, lineHeight: 1.5, wordBreak: 'break-all' }}
            >
              <WarningOutlined style={{ marginTop: 3 }} />
              <span>{prompt.notice}</span>
            </div>
          )}
          <div style={{ fontSize: 12.5, color: TEXT_PRIMARY, lineHeight: 1.5, wordBreak: 'break-all' }}>{prompt.action}</div>
          <div style={{ fontSize: 11.5, color: TEXT_SECONDARY }}>{prompt.reason} · {t.authorizeHint}</div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <Button size="small" type="primary" onClick={() => void respond(prompt.id, { decision: 'once' })}>
              {t.allowOnce}
            </Button>
            <Button size="small" onClick={() => void respond(prompt.id, { decision: 'session' })}>
              {t.allowSession}
            </Button>
            <Button size="small" type="text" style={{ color: STATUS_CRITICAL }} onClick={() => void respond(prompt.id, { decision: 'deny' })}>
              {t.deny}
            </Button>
          </div>
        </>
      ) : (
        <>
          <div style={{ fontSize: 12.5, color: TEXT_PRIMARY, lineHeight: 1.5 }}>{prompt.question}</div>
          <div style={{ fontSize: 11, color: TEXT_SECONDARY }}>{prompt.multiple ? t.multiple : t.single} · {t.answerHint}</div>
          {prompt.options.length > 0 &&
            (prompt.multiple ? (
              <Checkbox.Group
                value={selected}
                onChange={(values) => setSelected(values as string[])}
                style={{ display: 'flex', flexDirection: 'column', gap: 4 }}
                options={prompt.options.map((option) => ({ value: option.value, label: option.hint !== undefined ? `${option.label}（${option.hint}）` : option.label }))}
              />
            ) : (
              <Radio.Group value={selected[0]} onChange={(event) => setSelected([String(event.target.value)])} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {prompt.options.map((option) => (
                  <Radio key={option.value} value={option.value}>
                    {option.label}
                    {option.hint !== undefined && <span style={{ color: TEXT_SECONDARY, fontSize: 11, marginLeft: 6 }}>{option.hint}</span>}
                  </Radio>
                ))}
              </Radio.Group>
            ))}
          {prompt.allowFreeText && (
            <Input
              size="small"
              placeholder={t.freeTextPlaceholder}
              value={free}
              onChange={(event) => setFree(event.target.value)}
              onPressEnter={() => void respond(prompt.id, { values: selected, freeText: free.trim() })}
            />
          )}
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <Button size="small" type="primary" disabled={selected.length === 0 && free.trim() === ''} onClick={() => void respond(prompt.id, { values: selected, freeText: free.trim() })}>
              {t.submit}
            </Button>
            <Button size="small" type="text" onClick={() => void respond(prompt.id, { defer: true })}>
              {t.defer}
            </Button>
          </div>
        </>
      )}
      {nextPreview !== undefined && (
        <Typography.Text type="secondary" style={{ fontSize: 11, borderTop: `1px solid ${line}`, paddingTop: 6 }}>
          {t.next(nextPreview)}
        </Typography.Text>
      )}
      {floating && (
        <span
          aria-hidden
          className="cpm-prompt-arrow"
          data-side={arrowSide}
          style={{
            position: 'absolute',
            right: 28,
            width: 12,
            height: 12,
            background: bg,
            transform: 'rotate(45deg)',
            ...(arrowSide === 'top'
              ? { top: -7, borderLeft: `1px solid ${line}`, borderTop: `1px solid ${line}` }
              : { bottom: -7, borderRight: `1px solid ${line}`, borderBottom: `1px solid ${line}` }),
          }}
        />
      )}
    </div>
  );
}

export { promptPreview } from '../../store/prompts';
