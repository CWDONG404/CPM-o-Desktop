/**
 * 设置 › 系统提示词（全量放出版，2026-10-16）。
 *
 * 块结构（从上到下）：
 * ① 语种切换（同原版）；
 * ② 语音模型提示词 · <语种>：group='voice' 各段按拼装顺序（含运行时占位行）+ backfillSpeakDirective；
 * ③ 工具路由：toolRoutingTitle + 逐工具一句 + dynamicToolsHint；
 * ④ 评测档位提示词：localShowCardHint / frontendOnlyTaskPrompt / duplexOnlyTaskPrompt；
 * ⑤ 后台提示词（各语种共用）：brain 五个键 + brain-router.systemPrompt；
 * ⑥ 提示词预览。
 *
 * 深链：?ns=interaction&field=<任一前台段键> 先切到对应内置语种再高亮；
 *       ?ns=brain&field=… 及 ?ns=brain-router&field=systemPrompt 高亮对应行。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { PlusOutlined } from '@ant-design/icons';
import { Button, Segmented, Tag, message } from 'antd';
import {
  BACKFILL_SPEAK_DIRECTIVE_KEY,
  BACKGROUND_PROMPT_FIELDS,
  FOREGROUND_PROMPT_SEGMENTS,
  FOREGROUND_TOOL_HINT_SEGMENTS,
  foregroundSegmentKey,
} from '../../../../utils/promptSegments';
import { useConfig, useConfigMutation } from '../../../../hooks/useConfig';
import { useLocale } from '../../../../i18n/locale';
import { useMessages } from '../../../../i18n/messages';
import { TEXT_SECONDARY } from '../../../../theme/tokens';
import {
  BUILTIN_PROMPT_LANGUAGE_KEYS,
  CUSTOM_PROMPT_LANGUAGES_KEY,
  builtinPromptLanguageOf,
  readCustomPromptLanguages,
  type CustomPromptLanguage,
} from '../../../../utils/promptLanguages';
import { SAVED_FLASH_MS, currentValuesOf, toCompactRow } from '../../compact/compactModel';
import { useFocusFlash } from '../../compact/useFocusFlash';
import { BRAIN_ROUTER_NAMESPACE, BRAIN_SYSTEM_PROMPT, PROMPT_NAMESPACE, builtinBaseOfField } from '../../promptFields';
import { PromptPreviewPanel } from '../../PromptPreviewPanel';
import { AddPromptLanguageDialog } from '../../prompts/AddPromptLanguageDialog';
import { CustomLanguageRows } from '../../prompts/CustomLanguageRows';
import { PromptFieldRows } from '../../prompts/PromptFieldRows';
import {
  addCustomLanguage,
  baseLabelOf,
  builtinAvailable,
  customItemOf,
  defaultPaneLocale,
  paneLanguages,
  removeCustomLanguage,
  selectedLanguageOf,
  updateCustomLanguage,
} from '../../prompts/promptsModel';
import { PaneBlock } from '../PaneBlock';
import { useSectionHelpFallback } from '../useSectionHelp';
import type { PaneProps } from './paneProps';

/** 运行时现拼、不可编辑的占位行（告知用户顺序）。 */
function RuntimePlaceholderRow({ label }: { label: string }) {
  return (
    <div
      className="cpm-cfg-row cpm-prompt-runtime-placeholder"
      style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px', color: TEXT_SECONDARY, fontSize: 12 }}
    >
      <span style={{ flex: 1 }}>{label}</span>
      <Tag style={{ margin: 0, fontSize: 11 }}>运行时</Tag>
    </div>
  );
}

export function PromptsPane({ section, focus }: PaneProps) {
  const m = useMessages();
  const t = m.settings.prompts;
  useSectionHelpFallback(section);
  const uiLocale = useLocale();

  // --- interaction 面 ---
  const { data: interaction } = useConfig(PROMPT_NAMESPACE);
  const mutation = useConfigMutation(PROMPT_NAMESPACE);
  const fieldKeys = useMemo(() => new Set((interaction?.fields ?? []).map((field) => field.key)), [interaction]);
  const customField = interaction?.fields.find((field) => field.key === CUSTOM_PROMPT_LANGUAGES_KEY);
  const custom = useMemo(() => readCustomPromptLanguages(customField?.value), [customField?.value]);
  const languages = useMemo(() => paneLanguages(fieldKeys, custom), [fieldKeys, custom]);
  const [selected, setSelected] = useState<string>();
  const current = selectedLanguageOf(languages, selected ?? defaultPaneLocale(uiLocale, languages, custom));
  const customItem = current.builtin ? undefined : customItemOf(custom, current.locale);
  const customReadonly = customField === undefined || toCompactRow(customField).readonly;
  const [adding, setAdding] = useState(false);
  const [savedKey, setSavedKey] = useState<string | null>(null);
  const savedTimer = useRef<number>();
  useEffect(() => () => window.clearTimeout(savedTimer.current), []);

  // 深链：切语种 + 行高亮
  const focusNamespace = focus?.namespace;
  const focusKey = focus?.field;
  useEffect(() => {
    if (focusNamespace === undefined || focusKey === undefined) return;
    const base = builtinBaseOfField(focusNamespace, focusKey);
    if (base !== undefined) setSelected(builtinPromptLanguageOf(base).locale);
  }, [focusNamespace, focusKey]);

  const switchRef = useRef<HTMLDivElement>(null);
  const switchFlash = useFocusFlash(
    switchRef,
    focusNamespace === PROMPT_NAMESPACE && focusKey === CUSTOM_PROMPT_LANGUAGES_KEY ? CUSTOM_PROMPT_LANGUAGES_KEY : undefined,
    interaction !== undefined,
  );

  const builtinKeys = current.builtin ? BUILTIN_PROMPT_LANGUAGE_KEYS[current.base] : undefined;

  // 当前语种对应的深链字段（只把同语种的两键交给行高亮）
  const voiceSegKeys = current.builtin
    ? FOREGROUND_PROMPT_SEGMENTS.filter((s) => s.group === 'voice').map((s) => foregroundSegmentKey(s.id, current.base))
    : [];
  const voiceFocus =
    focusNamespace === PROMPT_NAMESPACE && voiceSegKeys.includes(focusKey ?? '') ? focusKey : undefined;

  const toolKeys = current.builtin
    ? FOREGROUND_PROMPT_SEGMENTS.filter((s) => s.group === 'tools').map((s) => foregroundSegmentKey(s.id, current.base))
    : [];
  const toolFocus =
    focusNamespace === PROMPT_NAMESPACE && toolKeys.includes(focusKey ?? '') ? focusKey : undefined;

  const profileKeys = current.builtin
    ? FOREGROUND_PROMPT_SEGMENTS.filter((s) => s.group === 'profiles').map((s) => foregroundSegmentKey(s.id, current.base))
    : [];
  const profileFocus =
    focusNamespace === PROMPT_NAMESPACE && profileKeys.includes(focusKey ?? '') ? focusKey : undefined;

  const backfillFocus =
    focusNamespace === PROMPT_NAMESPACE && focusKey === BACKFILL_SPEAK_DIRECTIVE_KEY ? focusKey : undefined;

  const brainFocus = focusNamespace === BRAIN_SYSTEM_PROMPT.namespace ? focusKey : undefined;
  const brainRouterFocus = focusNamespace === BRAIN_ROUTER_NAMESPACE ? focusKey : undefined;

  // brain / brain-router 键列表
  const brainKeys = BACKGROUND_PROMPT_FIELDS.filter((f) => f.namespace === 'brain').map((f) => f.key);
  const brainRouterKeys = BACKGROUND_PROMPT_FIELDS.filter((f) => f.namespace === BRAIN_ROUTER_NAMESPACE).map((f) => f.key);

  const writeCustom = (next: CustomPromptLanguage[], rowKey: string, onDone?: () => void): void => {
    mutation.mutate(
      { [CUSTOM_PROMPT_LANGUAGES_KEY]: next },
      {
        onSuccess: () => {
          setSavedKey(rowKey);
          window.clearTimeout(savedTimer.current);
          savedTimer.current = window.setTimeout(() => setSavedKey(null), SAVED_FLASH_MS);
          onDone?.();
        },
        onError: (failure) =>
          void message.error(m.common.saveFailed(failure instanceof Error ? failure.message : String(failure))),
      },
    );
  };
  const copyBases = (['zh-CN', 'en'] as const).filter((base) => builtinAvailable(base, fieldKeys));

  // voice 块：按拼装顺序，group='voice' 各段
  const voiceSegments = FOREGROUND_PROMPT_SEGMENTS.filter((s) => s.group === 'voice');
  // 在 taskPrompt 之后、delegationContract 之前插入「会话运行时上下文」占位
  // 在 delegationProtocol 之前（即 searchContract 之后）插入「会话切换记忆段」占位
  // 按原顺序：duplexProtocol → taskPrompt → [运行时] → delegationContract → queryProgressContract →
  //   searchContract → [切换记忆] → delegationProtocol → styleGuide → cardGuide → progressContract → multiTaskContract

  return (
    <>
      {/* ① 语种切换 */}
      <PaneBlock anchor="prompt-language" title={t.languageTitle} description={t.languageIntro}>
        <div ref={switchRef} className="cpm-cfg-rows" style={{ gap: 8 }}>
          <div
            className={`cpm-prompt-language-switch${switchFlash === CUSTOM_PROMPT_LANGUAGES_KEY ? ' cpm-cfg-row-focus' : ''}`}
            data-key={CUSTOM_PROMPT_LANGUAGES_KEY}
            style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '4px 10px', borderRadius: 8 }}
          >
            <div style={{ maxWidth: '100%', overflowX: 'auto' }}>
              <Segmented<string>
                value={current.locale}
                onChange={(value) => setSelected(value)}
                options={languages.map((language) => ({
                  value: language.locale,
                  label: language.label,
                  title: language.builtin
                    ? t.builtinHint
                    : t.customHint(language.locale, baseLabelOf(language.base)),
                }))}
              />
            </div>
            {customField !== undefined && (
              <Button
                size="small"
                type="dashed"
                icon={<PlusOutlined />}
                disabled={customReadonly}
                onClick={() => setAdding(true)}
              >
                {t.addLanguage}
              </Button>
            )}
          </div>
          <div
            className="cpm-prompt-language-intro"
            style={{ fontSize: 12, lineHeight: 1.6, color: TEXT_SECONDARY, padding: '0 10px' }}
          >
            {t.languageIntro}
          </div>
        </div>
      </PaneBlock>

      {/* ② 语音模型提示词（voice 段按拼装顺序） */}
      <PaneBlock anchor="prompt-voice" title={t.voiceTitle(current.label)} description={t.voiceIntro}>
        {builtinKeys !== undefined ? (
          <>
            {/* 按拼装顺序列出 voice 段，中间插入运行时占位行 */}
            {voiceSegments.map((seg, idx) => {
              const key = foregroundSegmentKey(seg.id, current.base);
              // taskPrompt 之后插「会话运行时上下文」
              const afterTaskPrompt = seg.id === 'taskPrompt';
              // searchContract 之后插「工具路由」（实际内容在下方工具路由块）与「会话切换记忆段」
              const afterSearchContract = seg.id === 'searchContract';
              return (
                <>
                  <PromptFieldRows
                    key={`${current.locale}-${key}`}
                    namespace={PROMPT_NAMESPACE}
                    keys={[key]}
                    {...(voiceFocus === key ? { focusField: key } : {})}
                    extraMeta={
                      <span style={{ fontSize: 11, color: TEXT_SECONDARY }}>
                        {t.segmentCondition(seg.condition, seg.tool)}
                      </span>
                    }
                  />
                  {afterTaskPrompt && (
                    <RuntimePlaceholderRow label={t.runtimeContextPlaceholder} />
                  )}
                  {afterSearchContract && (
                    <>
                      <RuntimePlaceholderRow label={t.toolRoutingPlaceholder} />
                      <RuntimePlaceholderRow label={t.runtimeRotationPlaceholder} />
                    </>
                  )}
                </>
              );
            })}
            {/* backfillSpeakDirective：各语种共用，独立一行 */}
            {fieldKeys.has(BACKFILL_SPEAK_DIRECTIVE_KEY) && (
              <PromptFieldRows
                namespace={PROMPT_NAMESPACE}
                keys={[BACKFILL_SPEAK_DIRECTIVE_KEY]}
                {...(backfillFocus !== undefined ? { focusField: backfillFocus } : {})}
                extraMeta={<Tag style={{ margin: 0 }}>{t.brainShared}</Tag>}
              />
            )}
          </>
        ) : customItem !== undefined ? (
          <CustomLanguageRows
            key={customItem.locale}
            item={customItem}
            readonly={customReadonly}
            saving={mutation.isPending}
            savedKey={savedKey}
            onPatch={(patch, rowKey, onDone) =>
              writeCustom(updateCustomLanguage(custom, customItem.locale, patch), rowKey, onDone)
            }
            onRemove={() =>
              writeCustom(removeCustomLanguage(custom, customItem.locale), 'remove', () => setSelected(undefined))
            }
          />
        ) : null}
        {/* 自定义语种说明：其余各段沿用 base 内置语种 */}
        {!current.builtin && (
          <div style={{ fontSize: 12, color: TEXT_SECONDARY, padding: '4px 10px' }}>
            {t.customLangOtherSegmentsNote(baseLabelOf(current.base))}
          </div>
        )}
      </PaneBlock>

      {/* ③ 工具路由（tools 段） */}
      {current.builtin && (
        <PaneBlock anchor="prompt-tools" title={t.toolsTitle} description={t.toolsIntro}>
          {FOREGROUND_PROMPT_SEGMENTS.filter((s) => s.group === 'tools').map((seg) => {
            const key = foregroundSegmentKey(seg.id, current.base);
            return (
              <PromptFieldRows
                key={`${current.locale}-${key}`}
                namespace={PROMPT_NAMESPACE}
                keys={[key]}
                {...(toolFocus === key ? { focusField: key } : {})}
                extraMeta={
                  <span style={{ fontSize: 11, color: TEXT_SECONDARY }}>
                    {t.segmentCondition(seg.condition, seg.tool)}
                  </span>
                }
              />
            );
          })}
        </PaneBlock>
      )}

      {/* ④ 评测档位提示词（profiles 段） */}
      {current.builtin && (
        <PaneBlock anchor="prompt-profiles" title={t.profilesTitle} description={t.profilesIntro}>
          {FOREGROUND_PROMPT_SEGMENTS.filter((s) => s.group === 'profiles').map((seg) => {
            const key = foregroundSegmentKey(seg.id, current.base);
            return (
              <PromptFieldRows
                key={`${current.locale}-${key}`}
                namespace={PROMPT_NAMESPACE}
                keys={[key]}
                {...(profileFocus === key ? { focusField: key } : {})}
                extraMeta={
                  <span style={{ fontSize: 11, color: TEXT_SECONDARY }}>
                    {t.segmentCondition(seg.condition, seg.tool)}
                  </span>
                }
              />
            );
          })}
        </PaneBlock>
      )}

      {/* ⑤ 后台提示词（各语种共用） */}
      <PaneBlock anchor="prompt-brain" title={t.brainFullTitle} description={t.brainFullIntro}>
        {/* brain 五个键 */}
        <PromptFieldRows
          namespace={BRAIN_SYSTEM_PROMPT.namespace}
          keys={brainKeys}
          extraMeta={<Tag style={{ margin: 0 }}>{t.brainShared}</Tag>}
          {...(brainFocus !== undefined ? { focusField: brainFocus } : {})}
        />
        {/* brain-router.systemPrompt */}
        <PromptFieldRows
          namespace={BRAIN_ROUTER_NAMESPACE}
          keys={brainRouterKeys}
          extraMeta={<Tag style={{ margin: 0 }}>{t.brainShared}</Tag>}
          {...(brainRouterFocus !== undefined ? { focusField: brainRouterFocus } : {})}
        />
      </PaneBlock>

      {/* ⑥ 提示词预览 */}
      <PaneBlock anchor="prompt" title={t.previewTitle} description={t.previewIntro}>
        <PromptPreviewPanel locale={current.locale} />
      </PaneBlock>

      <AddPromptLanguageDialog
        open={adding}
        custom={custom}
        values={interaction !== undefined ? currentValuesOf(interaction.fields) : {}}
        copyBases={copyBases}
        saving={mutation.isPending}
        onCancel={() => setAdding(false)}
        onSubmit={(item) =>
          writeCustom(addCustomLanguage(custom, item), 'add', () => {
            setAdding(false);
            setSelected(item.locale);
          })
        }
      />
    </>
  );
}
