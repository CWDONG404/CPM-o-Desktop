/**
 * 画布页（左栏「画布」入口）= 画布模板库：**Grid 画廊**——每张卡直接渲染模板实况（预设按数据示例画，
 * 自定义沙盒跑 1.6s 定格首帧，不常驻动）+ 名称 + 副标题；点卡进详情（CanvasTemplateDetail：元信息 / 复现口令 /
 * 数据示例 / 完整渲染代码 / 编辑 / 删除 / 直接运行）。
 * 官方模板（tpl_official_*）带「官方」标，可删可改；页头「更多 › 恢复官方模板」把官方定义覆盖回去。
 * 免灌数据的自足画板（数学/物理教学演示等 dataExample 为空）点开即用；试运行是本地临时渲染，
 * 不建会话画布实例、事件不回后台。tpl:<id> 怎么被后台复用收在副标题的帮助 tooltip 里。
 * 设置（X2）：页头「设置」开本页抽屉（canvas 配置面：自定义代码 / 体积与数量上限 / 事件回流，?settings= 深链）。
 * 文案全在 i18n 文案包的 canvas 面；官方模板的名字与示例标签按 canvasOfficial.displayTemplate 在**展示层**本地化
 * （库里存的仍是出厂原文，编辑弹窗拿到的也是原始记录）。
 */
import React from 'react';
import { Button, Dropdown, Empty, Modal, Segmented, Tooltip, message } from 'antd';
import { CaretRightOutlined, MoreOutlined, PlusOutlined, QuestionCircleOutlined, StarFilled, UndoOutlined } from '@ant-design/icons';
import { PageFrame } from '../layout/PageFrame';
import { FeatureSettingsButton, FeatureSettingsDrawer, useFeatureSettings } from '../components/settings/feature';
import { useMessages } from '../i18n/messages';
import { BG_CONTAINER, BORDER_SUBTLE, FONT_UTILITY, RADIUS_CARD, SURFACE_RAISED, TEXT_PRIMARY, TEXT_SECONDARY } from '../theme/tokens';
import { isOfficialTemplate, useCanvases, type CanvasTemplateRecord } from '../store/canvases';
import { CanvasSandbox } from '../components/canvas/CanvasSandbox';
import { SelectionCanvas } from '../components/canvas/presets/SelectionCanvas';
import { ChartCanvas } from '../components/canvas/presets/ChartCanvas';
import { TemplateDetail } from './CanvasTemplateDetail';
import { EditorModal, editorFrom, type EditorState } from './CanvasTemplateEditor';
import { displayTemplate, type CanvasMessages } from './canvasOfficial';
import { PREVIEW_FRAME, TemplateBadges, clock, errorText, kindLabel, previewChartHeight, selfContained } from './canvasTemplateMeta';

type Filter = 'all' | 'official' | 'ready' | 'data';
const FILTER_VALUES: readonly Filter[] = ['all', 'official', 'ready', 'data'];

/** 画廊卡里自定义沙盒试跑多久后定格（够画出代表帧，又不常驻烧循环）。 */
const PREVIEW_RUN_MS = 1600;

// ─── 画廊卡实况预览 ───────────────────────────────────────────

/** 卡内预览：预设按数据示例渲染；自定义沙盒缩放试跑 PREVIEW_RUN_MS 后定格。整体 pointer-events 关，点击穿给卡片。 */
function TemplatePreview({ record }: { record: CanvasTemplateRecord }) {
  const [paused, setPaused] = React.useState(false);
  React.useEffect(() => {
    if (record.source.kind !== 'custom') return;
    setPaused(false);
    const timer = window.setTimeout(() => setPaused(true), PREVIEW_RUN_MS);
    return () => window.clearTimeout(timer);
  }, [record.id, record.updatedAt, record.source.kind]);
  return (
    <div
      style={{
        height: PREVIEW_FRAME.height,
        overflow: 'hidden',
        pointerEvents: 'none',
        // 自定义沙盒是用户自己的页面，底照旧纯白；预设图表 / 选择卡的字与网格走主题 token，底用「白色面」（浅色方案即纯白，
        // 暗色方案是抬亮的卡片底）——缩略图把图例完整露出来以后，暗色方案里浅色图例字压在纯白上就看不见了
        background: record.source.kind === 'custom' ? '#fff' : SURFACE_RAISED,
        borderBottom: `${PREVIEW_FRAME.border}px solid ${BORDER_SUBTLE}`,
        borderRadius: `${RADIUS_CARD - 1}px ${RADIUS_CARD - 1}px 0 0`,
        padding: record.source.kind === 'custom' ? 0 : `${PREVIEW_FRAME.padTop}px ${PREVIEW_FRAME.padX}px 0`,
      }}
      aria-hidden
    >
      {record.source.kind === 'custom' ? (
        <div style={{ width: '166%', transform: 'scale(0.6)', transformOrigin: 'top left' }}>
          <CanvasSandbox code={record.source.code} data={record.dataExample ?? null} dataVersion={1} paused={paused} />
        </div>
      ) : record.source.preset === 'selection' ? (
        <SelectionCanvas data={record.dataExample} submitted={false} />
      ) : (
        <ChartCanvas chartType={record.source.preset} data={record.dataExample} frameHeight={previewChartHeight()} />
      )}
    </div>
  );
}

// ─── 直接运行（本地临时渲染：不建实例、事件不回后台） ──────────

function RunModal({ record, onClose }: { record: CanvasTemplateRecord | null; onClose(): void }) {
  const words = useMessages().canvas.run;
  const [lastEvent, setLastEvent] = React.useState<string | null>(null);
  const [runKey, setRunKey] = React.useState(0);
  React.useEffect(() => {
    setLastEvent(null);
    setRunKey(0);
  }, [record?.id]);
  if (record === null) return null;
  const noteEvent = (action: string, payload: unknown): void => {
    let text = '';
    try {
      text = payload === undefined || payload === null ? '' : JSON.stringify(payload);
    } catch {
      text = String(payload);
    }
    setLastEvent(`${action}${text !== '' ? ` ${text.slice(0, 160)}` : ''}`);
  };
  return (
    <Modal
      open
      onCancel={onClose}
      footer={null}
      width="min(980px, 94vw)"
      style={{ top: 36 }}
      destroyOnHidden
      title={
        <span style={{ display: 'flex', alignItems: 'center', gap: 10, paddingRight: 28 }}>
          <span>{record.name}</span>
          <span style={{ fontSize: 12, color: TEXT_SECONDARY, fontWeight: 400 }}>{selfContained(record) ? words.modeReady : words.modeData}</span>
          <span style={{ flex: 1 }} />
          <Button size="small" onClick={() => setRunKey((key) => key + 1)}>
            {words.again}
          </Button>
        </span>
      }
    >
      <div style={{ borderTop: `1px solid ${BORDER_SUBTLE}`, paddingTop: 14, maxHeight: '74vh', overflowY: 'auto' }}>
        {record.source.kind === 'custom' ? (
          <CanvasSandbox key={runKey} code={record.source.code} data={record.dataExample ?? null} dataVersion={1} onEvent={noteEvent} />
        ) : record.source.preset === 'selection' ? (
          <SelectionCanvas key={runKey} data={record.dataExample} submitted={false} onSubmit={(result) => noteEvent('select', result)} />
        ) : (
          <ChartCanvas key={runKey} chartType={record.source.preset} data={record.dataExample} expanded onPoint={(point) => noteEvent('point', point)} />
        )}
        <div style={{ marginTop: 10, fontSize: 11.5, color: TEXT_SECONDARY }}>{lastEvent !== null ? words.event(lastEvent) : words.idle}</div>
      </div>
    </Modal>
  );
}

// ─── 页面 ─────────────────────────────────────────────────────

export default function CanvasTemplatesPage() {
  const messages = useMessages();
  const words: CanvasMessages = messages.canvas;
  const page = messages.pageSettings.pages.canvas;
  const settings = useFeatureSettings('canvas');
  const templates = useCanvases((store) => store.templates);
  const refresh = useCanvases((store) => store.refresh);
  const removeTemplate = useCanvases((store) => store.removeTemplate);
  const restoreOfficialTemplates = useCanvases((store) => store.restoreOfficialTemplates);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [filter, setFilter] = React.useState<Filter>('all');
  const [running, setRunning] = React.useState<CanvasTemplateRecord | null>(null);
  const [editing, setEditing] = React.useState<EditorState | null>(null);
  const [modal, modalHolder] = Modal.useModal();

  React.useEffect(() => {
    void refresh();
  }, [refresh]);

  // 展示用副本：官方模板的名字与示例标签按界面语言本地化（原始记录只交给编辑弹窗与写回接口）
  const view = React.useMemo(() => new Map(templates.map((record) => [record.id, displayTemplate(record, words)])), [templates, words]);
  const display = (record: CanvasTemplateRecord): CanvasTemplateRecord => view.get(record.id) ?? record;

  const shown = templates.filter((record) =>
    filter === 'all' ? true : filter === 'ready' ? selfContained(record) : filter === 'official' ? isOfficialTemplate(record) : !selfContained(record),
  );
  const selected = selectedId !== null ? templates.find((record) => record.id === selectedId) : undefined;

  const confirmRestore = (): void => {
    void modal.confirm({
      title: words.restoreConfirm.title,
      content: words.restoreConfirm.body,
      okText: words.restoreConfirm.ok,
      cancelText: words.restoreConfirm.cancel,
      onOk: () =>
        restoreOfficialTemplates()
          .then((restored) => void message.success(words.restored(restored.length)))
          .catch((error) => void message.error(words.restoreFailed(errorText(error)))),
    });
  };
  // 删除：危险样式二次确认；失败如实报错并留在详情页（原先 catch 掉静默回画廊，用户以为删了）
  const confirmRemove = (record: CanvasTemplateRecord): void => {
    const name = display(record).name;
    void modal.confirm({
      title: words.removeConfirm.title(name),
      content: isOfficialTemplate(record) ? words.removeConfirm.officialBody : words.removeConfirm.body,
      okText: words.removeConfirm.ok,
      okButtonProps: { danger: true },
      cancelText: words.removeConfirm.cancel,
      // 返回 Promise：确认按钮转圈到请求结束；失败报错后弹窗照样关、停在详情页
      onOk: () =>
        removeTemplate(record.id)
          .then(() => {
            void message.success(words.removed(name));
            setSelectedId(null);
          })
          .catch((error) => void message.error(words.removeFailed(errorText(error)))),
    });
  };

  return (
    <PageFrame
      title={words.title}
      description={
        <span>
          {words.description}
          <Tooltip title={words.refHint}>
            <QuestionCircleOutlined aria-label={words.refHintAria} style={{ marginInlineStart: 6, cursor: 'help' }} />
          </Tooltip>
        </span>
      }
      actions={
        // 一组整体换行（PageFrame 动作区 flexWrap）：组内不拆行，免得筛选和按钮各占一行
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'nowrap' }}>
          <Segmented
            size="small"
            value={filter}
            onChange={(value) => setFilter(value as Filter)}
            options={FILTER_VALUES.map((value) => ({ value, label: words.filters[value] }))}
          />
          <FeatureSettingsButton settings={settings} title={page.title} size="small" />
          <Button type="primary" size="small" icon={<PlusOutlined />} onClick={() => setEditing(editorFrom(null, words.editor))}>
            {words.newTemplate}
          </Button>
          <Dropdown
            trigger={['click']}
            placement="bottomRight"
            menu={{
              items: [{ key: 'restore', icon: <UndoOutlined />, label: words.restore }],
              onClick: ({ key }) => {
                if (key === 'restore') confirmRestore();
              },
            }}
          >
            <Button size="small" type="text" icon={<MoreOutlined />} aria-label={words.moreAria} />
          </Dropdown>
        </div>
      }
    >
      {modalHolder}
      {selected !== undefined ? (
        <TemplateDetail
          record={display(selected)}
          onBack={() => setSelectedId(null)}
          onRun={() => setRunning(display(selected))}
          onEdit={() => setEditing(editorFrom(selected, words.editor))}
          onRemove={() => confirmRemove(selected)}
        />
      ) : templates.length === 0 ? (
        <Empty description={words.empty.description} style={{ marginTop: 60 }}>
          <Button icon={<UndoOutlined />} onClick={confirmRestore}>
            {words.restore}
          </Button>
        </Empty>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: 14 }}>
          {shown.map(display).map((record) => (
            <div
              key={record.id}
              role="button"
              tabIndex={0}
              onClick={() => setSelectedId(record.id)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') setSelectedId(record.id);
              }}
              style={{
                border: `1px solid ${BORDER_SUBTLE}`,
                borderRadius: RADIUS_CARD,
                background: BG_CONTAINER,
                cursor: 'pointer',
                overflow: 'hidden',
                minWidth: 0,
                display: 'flex',
                flexDirection: 'column',
              }}
            >
              <TemplatePreview record={record} />
              <div style={{ padding: '10px 12px 12px', display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <StarFilled style={{ color: '#eda100', fontSize: 11, flex: 'none' }} />
                  <span style={{ flex: 1, minWidth: 0, fontSize: 13.5, fontWeight: 500, color: TEXT_PRIMARY, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {record.name}
                  </span>
                  <TemplateBadges record={record} />
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span style={{ flex: 1, minWidth: 0, fontSize: 11.5, color: TEXT_SECONDARY, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {kindLabel(record, words)} · {words.card.usage(record.usageCount)} · <span style={{ fontFamily: FONT_UTILITY }}>{clock(record.updatedAt)}</span>
                  </span>
                  <Tooltip title={selfContained(record) ? words.card.runReady : words.card.runData}>
                    <Button
                      type="text"
                      size="small"
                      aria-label={words.card.runAria(record.name)}
                      icon={<CaretRightOutlined />}
                      onClick={(event) => {
                        event.stopPropagation();
                        setRunning(record);
                      }}
                    />
                  </Tooltip>
                </div>
              </div>
            </div>
          ))}
          {shown.length === 0 && (
            <div style={{ gridColumn: '1 / -1' }}>
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={words.empty.filtered} />
            </div>
          )}
        </div>
      )}
      <RunModal record={running} onClose={() => setRunning(null)} />
      <EditorModal state={editing} onClose={() => setEditing(null)} />
      <FeatureSettingsDrawer feature="canvas" open={settings.open} onClose={settings.close} focus={settings.focus} title={page.title} description={page.description} />
    </PageFrame>
  );
}
