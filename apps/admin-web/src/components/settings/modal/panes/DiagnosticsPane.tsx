/**
 * 设置 › 开发者（key 仍是 diagnostics；10-16 · 08-08「用户用的和开发用的分开」，开发者内容集中在这一处、不藏不删）：
 * ① 一行指引：就绪体检已并入就绪中心 → 打开（关设置弹窗、openReadiness()；就绪中心抽屉挂在侧栏）；
 * ② 观测页：8 行链接（图标 + 名称，一句说明进解释面板；点击关弹窗跳 /diagnostics/<page>）；
 * ③ 开发者选项：调试开关 / 遥测 / 指标 / 分流 / 通信记录（wire 台账）/ 内置工具 / 评测桥 / 评测服务的紧凑行，未被任何组认领的配置面
 *   （catchAll，如 MCP 预热与总开关）也在这里；MCP 组的解释面板附注「MCP 服务与工具开关在能力页」。规则闸去了自动化页、工具注册表去了能力页；
 * ④ 构建信息：提交 / 构建时间 / Node / 渠道 / 平台（从关于页搬来，BuildInfoRows）。
 * 原来的「系统提示词预览 ›」跳转行去掉（左栏「系统提示词」组就有预览块，旧锚点 ?g=prompt-preview 照旧直达）。
 */
import { RightOutlined, SafetyCertificateOutlined } from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { useMessages } from '../../../../i18n/messages';
import { openReadiness } from '../../../../store/readiness';
import { closeSettings } from '../../../../store/settingsModal';
import { BuildInfoRows } from '../../BuildInfoRows';
import { SettingRow } from '../../compact';
import { DIAG_PAGES, diagnosticsPath, type DiagPageKey } from '../../settingsSections';
import { NamespaceGroupPane, type NamespaceGroupDef } from '../NamespaceGroupPane';
import { PaneBlock } from '../PaneBlock';
import { diagPageIcon } from '../settingsIcons';
import { useSectionHelpFallback } from '../useSectionHelp';
import { GuideRow } from './GuideRow';
import type { PaneProps } from './paneProps';

const MCP = 'mcp';

/** 就绪体检指引行：关掉设置弹窗、打开就绪中心（两个浮层不叠着开）。 */
export function openReadinessFromSettings(): void {
  closeSettings();
  openReadiness();
}

export function DiagnosticsPane({ section, focus }: PaneProps) {
  const m = useMessages();
  const t = m.settings.modal.diagnostics;
  const navigate = useNavigate();
  useSectionHelpFallback(section);
  const go = (page: DiagPageKey): void => {
    closeSettings();
    void navigate(diagnosticsPath(page));
  };
  const groups: NamespaceGroupDef[] = section.available.map((namespace) => (namespace === MCP ? { namespace, note: t.mcpMoved } : { namespace }));
  return (
    <>
      <GuideRow guide="readiness" icon={<SafetyCertificateOutlined />} text={t.readinessGuide(m.readiness.title)} linkLabel={t.openReadiness(m.readiness.title)} onClick={openReadinessFromSettings} />
      <PaneBlock anchor="observe" title={t.observeTitle} description={t.observeIntro}>
        <div className="cpm-settings-observe cpm-cfg-rows">
          {(section.pages ?? []).map((page) => {
            const text = m.settings.diagPages[DIAG_PAGES[page].text];
            return (
              <SettingRow
                key={page}
                className="cpm-settings-observe-row"
                data-key={`page:${page}`}
                dense
                label={
                  <>
                    <span className="cpm-settings-observe-icon" aria-hidden>{diagPageIcon(page)}</span>
                    {text.label}
                  </>
                }
                helpTitle={text.label}
                help={text.description}
                control={<RightOutlined className="cpm-settings-observe-chevron" aria-hidden />}
                onClick={() => go(page)}
              />
            );
          })}
        </div>
      </PaneBlock>
      <PaneBlock anchor="developer" title={t.developerTitle} description={t.developerIntro}>
        <NamespaceGroupPane groups={groups} {...(focus !== undefined ? { focus } : {})} />
      </PaneBlock>
      <PaneBlock anchor="build" title={t.buildTitle} description={t.buildIntro}>
        <BuildInfoRows />
      </PaneBlock>
    </>
  );
}
