/**
 * 「拉取原生配方」弹窗：先选来源（下拉框，默认 = 来源目录里的默认来源）→ 自动拉取 → 选配方（默认项排第一）
 * → 逐字段预览新旧值，按组（MiniCPM-o 5.5 配方 / 提示词 / 路由器）勾选 → 确认写入（服务端重拉比对指纹后写，版本历史可回滚）。
 *
 * 来源类型是开放的（core 侧按 type 注册适配器，下游适配器自带类型与缺省条目）：界面不假设它是封闭枚举——
 * 类型名没有对应文案就原样显示类型串；装不了的来源（服务端 ready=false，失败码 source-unknown）**照样列出来、照样能选**，
 * 选中后由服务端的失败文案就地说明为什么用不了（不自己另造一句，也不把条目藏掉——存量配置里的条目得看得见）。
 * 失败一律就地说清：哪个来源、哪一步失败、下一步怎么办（按服务端失败码出六语文案）。
 * 自定义 URL 来源在弹窗里临时填地址（不改设置），可一键填入首页目录。
 *
 * 一键「应用推荐配方」（设置 › 模型与端点，「使用」一个协议变了又没存全配方的条目之后）复用本弹窗：prefer 带上条目协议 / 地址
 * （来源不钉死，用默认来源），拉取后按 recipeMatch.pickPreferredRecipe 预选配方（顶部一句「已按『条目』预选」）；rememberLabel 给了就多一个默认勾上的
 * 「同时记到条目」；写入成功后 onApplied({配方, 勾选分组, remember}) 由调用方收尾（清提示、勾着就把配方项存回条目）。
 * 不传这些参数时行为与原来一致。
 */
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Checkbox, Empty, Input, Modal, Select, Space, Spin, Tag, Typography, message } from 'antd';
import type { O5RecipeFailure, O5RecipeGroup, O5RecipePreview, O5RecipePullResult, O5RecipeSourceView } from '../../types/api';
import { applyO5Recipe, fetchO5RecipeSources, pullO5Recipes } from '../../api/admin';
import { useConfigRegistry } from '../../hooks/useConfig';
import { useMessages } from '../../i18n/messages';
import { DeploymentInfo } from './DeploymentInfo';
import { RecipeFailureAlert } from './RecipeFailureAlert';
import { RecipeFieldGroup } from './RecipeFieldGroup';
import { canRememberRecipe, pickPreferredRecipe, preferenceMissed, type RecipePreference } from './recipeMatch';
import { defaultGroups, failureView, groupFields, sourceName, writeCount, type FailureContext, type RecipeMessages } from './recipeText';

const QUERY_KEY_SOURCES = ['o5-recipe-sources'] as const;
const QUERY_KEY_CONFIG = 'config';
const MODAL_WIDTH = 960;
const SUCCESS_TOAST_SECONDS = 6;

/** 类型标签：文案包里有就用，没有（下游适配器自带的类型 / 本机没装适配器的类型）就原样显示类型串。 */
function sourceTypeLabel(type: string, t: RecipeMessages): string {
  return (t.sourceTypes as Record<string, string | undefined>)[type] ?? type;
}

/** url 来源只有填了地址才自动拉；其余来源选中即拉（没就绪也拉：服务端回的失败文案就是指路）。 */
function shouldAutoPull(source: O5RecipeSourceView, url: string): boolean {
  return source.type !== 'url' || url.trim() !== '';
}

/** 写入成功后交给调用方的结果。 */
export interface O5RecipeApplied {
  /** 所选配方的预览（字段 next = 校验归一后的值）。 */
  recipe: O5RecipePreview;
  /** 本次勾选写入的分组。 */
  groups: O5RecipeGroup[];
  /** 是否勾着「同时记到条目」（没给 rememberLabel / 不可勾时为 false）。 */
  remember: boolean;
}

export interface O5RecipeModalProps {
  onClose: () => void;
  /** 预选偏好（一键「应用推荐配方」：条目协议 / 地址 / 名称，可选再钉一类来源）；缺省 = 默认来源 + 默认配方。 */
  prefer?: RecipePreference;
  /** 给了就出「同时记到『…』」勾选框（默认勾上；能不能勾见 canRememberRecipe）。 */
  rememberLabel?: string;
  /** 写入成功后调用（在 onClose 之前）。 */
  onApplied?: (applied: O5RecipeApplied) => void;
}

export function O5RecipeModal({ onClose, prefer, rememberLabel, onApplied }: O5RecipeModalProps) {
  const m = useMessages();
  const t = m.settings.o5Recipe;
  const queryClient = useQueryClient();
  const registry = useConfigRegistry();
  const sourcesQuery = useQuery({ queryKey: QUERY_KEY_SOURCES, queryFn: fetchO5RecipeSources, staleTime: 0 });
  const [sourceId, setSourceId] = useState<string>();
  const [urlDraft, setUrlDraft] = useState('');
  const [result, setResult] = useState<O5RecipePullResult>();
  const [recipeId, setRecipeId] = useState<string>();
  const [groups, setGroups] = useState<O5RecipeGroup[]>([]);
  const [applyFailure, setApplyFailure] = useState<O5RecipeFailure>();
  const [remember, setRemember] = useState(true);
  const pull = useMutation({ mutationFn: pullO5Recipes });
  const apply = useMutation({ mutationFn: applyO5Recipe });

  const sources = sourcesQuery.data?.sources ?? [];
  const source = sources.find((item) => item.id === sourceId);
  // 失败文案里「换去推荐配方那一条」指的就是目录类来源：取它在当前配置里的名字，一条都没有时用文案包的缺省名
  const catalog = sources.find((item) => item.type === 'url');
  const suggestedUrl = catalog?.suggestedUrls?.[0] ?? '';
  const failureContext = (kind: O5RecipeSourceView['type'], name: string): FailureContext => ({
    kind,
    sourceName: name,
    suggestedUrl,
  });

  const runPull = (target: O5RecipeSourceView, url: string) => {
    setResult(undefined);
    setApplyFailure(undefined);
    pull.mutate(
      { sourceId: target.id, ...(target.type === 'url' && url.trim() !== '' ? { url: url.trim() } : {}) },
      {
        onSuccess: (data) => {
          setResult(data);
          // 没有偏好时就是目录里的第一份（默认配方排第一）
          const first = pickPreferredRecipe(data.recipes, prefer);
          setRecipeId(first?.id);
          setGroups(first !== undefined ? defaultGroups(first) : []);
        },
        onError: (error) => void message.error(String(error.message)),
      },
    );
  };

  const selectSource = (target: O5RecipeSourceView) => {
    setSourceId(target.id);
    const url = target.url ?? '';
    setUrlDraft(url);
    setResult(undefined);
    setApplyFailure(undefined);
    if (shouldAutoPull(target, url)) runPull(target, url);
  };

  // 来源列表到了：选中偏好类型的来源（一键推荐配方 = 本发行注册的推荐来源），没有就选默认来源，并自动拉取（只做一次）
  useEffect(() => {
    const data = sourcesQuery.data;
    if (data === undefined || sourceId !== undefined) return;
    const preferred = prefer?.sourceType !== undefined ? data.sources.find((item) => item.type === prefer.sourceType) : undefined;
    const initial = preferred ?? data.sources.find((item) => item.id === data.defaultSourceId) ?? data.sources[0];
    if (initial !== undefined) selectSource(initial);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在来源列表首次到达时初始化
  }, [sourcesQuery.data]);

  const recipe = result?.recipes.find((item) => item.id === recipeId);
  const count = recipe !== undefined ? writeCount(recipe, groups) : 0;
  const rememberable = rememberLabel !== undefined && canRememberRecipe(recipe, groups, prefer);
  const preferDialect = prefer?.dialect?.trim() ?? '';

  const selectRecipe = (id: string) => {
    setRecipeId(id);
    setApplyFailure(undefined);
    const next = result?.recipes.find((item) => item.id === id);
    setGroups(next !== undefined ? defaultGroups(next) : []);
  };

  const toggleGroup = (group: O5RecipeGroup, checked: boolean) => {
    setGroups((current) => (checked ? [...new Set([...current, group])] : current.filter((item) => item !== group)));
  };

  const namespaceLabel = (namespace: string): string => registry.data?.find((item) => item.namespace === namespace)?.label ?? namespace;

  const handleApply = () => {
    if (result === undefined || recipe === undefined || source === undefined) return;
    setApplyFailure(undefined);
    apply.mutate(
      {
        sourceId: result.sourceId,
        recipeId: recipe.id,
        groups,
        fingerprint: recipe.fingerprint,
        ...(source.type === 'url' && urlDraft.trim() !== '' ? { url: urlDraft.trim() } : {}),
      },
      {
        onSuccess: (data) => {
          if (data.ok) {
            void queryClient.invalidateQueries({ queryKey: [QUERY_KEY_CONFIG] });
            const parts = Object.entries(data.versions).map(([namespace, version]) => t.appliedPart(namespaceLabel(namespace), version));
            void message.success(t.applied(parts.join(' · ')), SUCCESS_TOAST_SECONDS);
            onApplied?.({ recipe, groups, remember: rememberable && remember });
            onClose();
            return;
          }
          if (data.failure?.code === 'changed') {
            void message.warning(t.refreshedAfterChange, SUCCESS_TOAST_SECONDS);
            runPull(source, urlDraft);
            return;
          }
          setApplyFailure(data.failure);
        },
        onError: (error) => void message.error(String(error.message)),
      },
    );
  };

  const resultName = result !== undefined ? sourceName({ id: result.sourceId, label: result.sourceLabel }, t) : '';
  const pullFailure = result?.failure !== undefined ? failureView(result.failure, failureContext(result.sourceType, resultName), t) : undefined;
  const applyFailureView = applyFailure !== undefined && result !== undefined ? failureView(applyFailure, failureContext(result.sourceType, resultName), t) : undefined;

  return (
    <Modal
      open
      title={t.modalTitle}
      width={MODAL_WIDTH}
      onCancel={onClose}
      cancelText={m.common.cancel}
      okText={t.confirm(count)}
      okButtonProps={{ disabled: count === 0, loading: apply.isPending }}
      onOk={handleApply}
      destroyOnClose
    >
      <Typography.Paragraph type="secondary">{t.intro}</Typography.Paragraph>
      {prefer?.label !== undefined && preferDialect !== '' && <Alert type="info" showIcon style={{ marginBottom: 16 }} message={t.preferIntro(prefer.label, preferDialect)} data-testid="recipe-prefer-intro" />}
      {sourcesQuery.isLoading && <Spin tip={t.loadingSources} />}
      {sourcesQuery.data !== undefined && sources.length === 0 && <Alert type="warning" showIcon message={t.noSources} style={{ marginBottom: 16 }} />}
      {sources.length > 0 && (
        <Space direction="vertical" size={12} style={{ width: '100%', marginBottom: 16 }}>
          <Space wrap>
            <Typography.Text strong>{t.sourceLabel}</Typography.Text>
            <Select
              style={{ minWidth: 280 }}
              value={sourceId}
              onChange={(id: string) => {
                const target = sources.find((item) => item.id === id);
                if (target !== undefined) selectSource(target);
              }}
              options={sources.map((item) => ({
                value: item.id,
                label: (
                  <Space size={6}>
                    <span>{sourceName(item, t)}</span>
                    <Tag style={{ marginInlineEnd: 0 }}>{sourceTypeLabel(item.type, t)}</Tag>
                  </Space>
                ),
              }))}
              data-testid="recipe-source-select"
            />
            {source !== undefined && source.type !== 'url' && (
              <Button onClick={() => runPull(source, urlDraft)} loading={pull.isPending}>
                {result !== undefined ? t.repull : t.pull}
              </Button>
            )}
          </Space>
          {source?.type === 'url' && (
            <Space.Compact style={{ width: '100%' }}>
              <Input
                value={urlDraft}
                placeholder={t.urlPlaceholder}
                onChange={(event) => setUrlDraft(event.target.value)}
                onPressEnter={() => runPull(source, urlDraft)}
                addonBefore={t.urlLabel}
                aria-label={t.urlLabel}
              />
              <Button type="primary" onClick={() => runPull(source, urlDraft)} loading={pull.isPending} disabled={urlDraft.trim() === ''}>
                {t.pull}
              </Button>
            </Space.Compact>
          )}
          {source?.type === 'url' && suggestedUrl !== '' && urlDraft.trim() !== suggestedUrl && (
            <Button type="link" size="small" style={{ paddingInline: 0 }} onClick={() => setUrlDraft(suggestedUrl)}>
              {t.useSuggested}：{suggestedUrl}
            </Button>
          )}
        </Space>
      )}
      {pull.isPending && <Spin tip={t.pulling} style={{ display: 'block', marginBottom: 16 }} />}
      {pullFailure !== undefined && <RecipeFailureAlert view={pullFailure} />}
      {result?.deployment !== undefined && <DeploymentInfo info={result.deployment} />}
      {result !== undefined && result.ok && result.recipes.length === 0 && <Empty />}
      {result !== undefined && result.ok && result.recipes.length > 0 && (
        <>
          <Space direction="vertical" size={4} style={{ width: '100%', marginBottom: 12 }}>
            <Space wrap>
              <Typography.Text strong>{t.recipeLabel}</Typography.Text>
              <Select
                style={{ minWidth: 360 }}
                value={recipeId}
                onChange={selectRecipe}
                options={result.recipes.map((item) => ({
                  value: item.id,
                  label: (
                    <Space size={6}>
                      <span>{item.label}</span>
                      {item.default && <Tag color="blue">{t.defaultTag}</Tag>}
                    </Space>
                  ),
                }))}
                data-testid="recipe-select"
              />
            </Space>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {t.location(result.location)}
            </Typography.Text>
            {recipe?.description !== undefined && <Typography.Paragraph style={{ marginBottom: 0 }}>{recipe.description}</Typography.Paragraph>}
            {recipe?.notes !== undefined && (
              <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 0 }}>
                {t.notes}：{recipe.notes}
              </Typography.Paragraph>
            )}
          </Space>
          {preferenceMissed(result.recipes, prefer) && <Alert type="warning" showIcon style={{ marginBottom: 12 }} message={t.preferNoMatch(preferDialect)} data-testid="recipe-prefer-miss" />}
          {result.warnings.length > 0 && (
            <Alert type="warning" showIcon style={{ marginBottom: 12 }} message={t.skippedEntries(result.warnings.length)} description={result.warnings.join('\n')} />
          )}
          <Alert type="info" showIcon style={{ marginBottom: 12 }} message={t.previewOnly} />
          {rememberable && rememberLabel !== undefined && (
            <div style={{ marginBottom: 12 }}>
              <Checkbox checked={remember} onChange={(event) => setRemember(event.target.checked)} data-testid="recipe-remember">
                {t.rememberToEntry(rememberLabel)}
              </Checkbox>
            </div>
          )}
          {applyFailureView !== undefined && <RecipeFailureAlert view={applyFailureView} />}
          {recipe !== undefined &&
            [...groupFields(recipe)].map(([group, fields]) => (
              <RecipeFieldGroup
                key={group}
                group={group}
                fields={fields}
                {...(group !== 'other' ? { checked: groups.includes(group), onToggle: (checked: boolean) => toggleGroup(group, checked) } : {})}
              />
            ))}
        </>
      )}
    </Modal>
  );
}
