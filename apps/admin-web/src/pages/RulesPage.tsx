/**
 * 自动化页（侧栏「自动化」，路由 /automation）：不经过大模型的条件反射规则。三个页签——
 * - 规则：规则表（真 CRUD + 启停；RuleTable）+ 新建 / 编辑抽屉（RuleEditorDrawer）；
 * - 唤醒与人脸：唤醒词 / 人脸引擎状态 + 人脸注册（RulePerception）；
 * - 命中记录：规则被触发后的执行结果（RuleHitLog）。
 *
 * 设计留痕（UI 规范 §8）：
 * - 受众=CPM-o Desktop 开发者；唯一任务=「一眼看清哪些规则在生效、任务模型提议的规则等着审、最近谁被触发了」。
 * - 界面不出内部代号（G1 / G2 / G3 → 人话小标题）；内部名留在代码与设置 › 诊断里。
 * - 反模板自查：待审核置顶是数据排序（任务模型生成且未启用=需要人拍板），不是装饰性 hero。
 * - 已否决方向：规则编辑用 JSON 编辑器（表单能表达全部字段且更防错，放弃）。
 *
 * 数据（curl 已核实契约，2026-08-31）：
 * - GET/POST/PUT/DELETE /api/v1/rules + POST /rules/:id/enable（读写都走 core RuleGateway；网关未接时接口 503，「规则」页签如实报加载失败，其余页签与「设置」照常）；
 * - 唤醒与人脸走 /api/v1/perception/*；命中记录走 GET /api/v1/metrics/events?kind=reflex_action_ms。
 * 表单参数键 = rule-gate 真正读取的键（utils/ruleParams；旧键由 core rule-gate/params 兼容读取）。
 * 页签与地址 ?tab= 双向同步（缺省 = 规则；切页签 replace，其它参数保留）——唤醒与人脸参数的页内家是 ?tab=perception（settings/pageHomes）。
 * 设置（X2）：页头「设置」开本页抽屉（perception 唤醒与人脸检测 + rule-gate 输入过滤与自动触发，?settings= 深链）。
 */
import { useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { PlusOutlined } from '@ant-design/icons';
import { Button, Tabs } from 'antd';
import { fetchRules } from '../api/admin';
import type { Rule } from '../types/api';
import { PageHeader } from '../components/PageHeader';
import { FeatureSettingsButton, FeatureSettingsDrawer, useFeatureSettings } from '../components/settings/feature';
import { useMessages } from '../i18n/messages';
import { SectionCard } from '../components/SectionCard';
import { LoadError, PageLoading } from '../components/LoadState';
import { QUERY_KEY_RULES, RuleEditorDrawer } from './RuleEditorDrawer';
import { RuleHitLogCard, hitCountsByRule, useRuleHits } from './RuleHitLog';
import { PerceptionTab } from './RulePerception';
import { RuleTable } from './RuleTable';

const TAB_KEYS = ['rules', 'perception', 'hits'] as const;
export type RulesTab = (typeof TAB_KEYS)[number];
const DEFAULT_TAB: RulesTab = 'rules';

/** 地址 ?tab= → 页签（缺省 / 不认识的值 = 规则）。 */
export function rulesTabOf(search: string): RulesTab {
  const value = new URLSearchParams(search).get('tab');
  return (TAB_KEYS as readonly (string | null)[]).includes(value) ? (value as RulesTab) : DEFAULT_TAB;
}

/** 切到某页签后的 search：写 ?tab=（默认页签去掉参数），其它参数（settings 等）原样保留。 */
export function rulesTabSearch(search: string, tab: RulesTab): string {
  const params = new URLSearchParams(search);
  if (tab === DEFAULT_TAB) params.delete('tab');
  else params.set('tab', tab);
  const rest = params.toString();
  return rest === '' ? '' : `?${rest}`;
}

export default function RulesPage() {
  const page = useMessages().pageSettings.pages.automation;
  const settings = useFeatureSettings('automation');
  const location = useLocation();
  const navigate = useNavigate();
  const rulesQuery = useQuery({ queryKey: QUERY_KEY_RULES, queryFn: fetchRules });
  const { query: hitsQuery, hits } = useRuleHits();
  const tab = rulesTabOf(location.search);
  const selectTab = (key: string): void => {
    const next = (TAB_KEYS as readonly string[]).includes(key) ? (key as RulesTab) : DEFAULT_TAB;
    void navigate({ pathname: location.pathname, search: rulesTabSearch(location.search, next), hash: location.hash }, { replace: true });
  };
  // 抽屉：open + 编辑对象（null = 新建）
  const [drawer, setDrawer] = useState<{ open: boolean; editing: Rule | null }>({ open: false, editing: null });

  if (rulesQuery.isLoading) return <PageLoading />;

  return (
    <div>
      <PageHeader
        title="自动化"
        description="不经过大模型的条件反射：满足触发条件就直接开口、调工具或派后台任务；任务模型提议的规则须你启用才生效"
        extra={
          <>
            <FeatureSettingsButton settings={settings} title={page.title} />
            <Button type="primary" icon={<PlusOutlined />} onClick={() => setDrawer({ open: true, editing: null })}>
              新建规则
            </Button>
          </>
        }
      />
      <Tabs
        activeKey={tab}
        onChange={selectTab}
        items={[
          {
            key: 'rules',
            label: '规则',
            // 规则接口失败只影响这一页签：唤醒与人脸、命中记录与本页「设置」照常可用（它们走各自的接口）
            children: rulesQuery.error ? (
              <LoadError title="规则列表" error={rulesQuery.error} onRetry={() => void rulesQuery.refetch()} />
            ) : (
              <SectionCard title="规则表" hint="任务模型提议、还没启用的排在最前，等你审">
                <RuleTable rules={rulesQuery.data ?? []} hitCounts={hitCountsByRule(hits)} onEdit={(rule) => setDrawer({ open: true, editing: rule })} />
              </SectionCard>
            ),
          },
          { key: 'perception', label: '唤醒与人脸', children: <PerceptionTab /> },
          {
            key: 'hits',
            label: '命中记录',
            children: <RuleHitLogCard hits={hits} loading={hitsQuery.isLoading} failed={hitsQuery.error != null} />,
          },
        ]}
      />
      <RuleEditorDrawer open={drawer.open} editing={drawer.editing} onClose={() => setDrawer((prev) => ({ ...prev, open: false }))} />
      <FeatureSettingsDrawer feature="automation" open={settings.open} onClose={settings.close} focus={settings.focus} title={page.title} description={page.description} />
    </div>
  );
}
