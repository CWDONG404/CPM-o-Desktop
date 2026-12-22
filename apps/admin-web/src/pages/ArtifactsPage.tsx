/**
 * 成果页（原型屏 5）：后台做出来的东西——工件（memory_l2 kind=artifact）、笔记（note）、
 * 命令输出（executor_runs）、照片（前台 take_photo 拍下的，GET /photos）——按天归档；右栏详情（可拖宽）。
 * 搜索走 /memory/search（混合检索）。
 * 照片：卡片是缩略图 + 分辨率 · 大小；详情是原图（点开预览）+ 拍摄时间 / 分辨率 / 大小 + 保存 / 删除（确认）/ 打开所在会话。
 * 照片相关文案走 messages.photos（本页其余老文案的多语言迁移另记）。
 */
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CloseOutlined, DeleteOutlined, FileTextOutlined, MessageOutlined, SearchOutlined } from '@ant-design/icons';
import { Button, Image, Input, Popconfirm, Segmented, Tag, Typography, message } from 'antd';
import type { PhotoInfo } from '@cpmo/protocol';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { fetchExecutorRuns, fetchMemory, fetchMemoryL2, searchMemory } from '../api/admin';
import { formatClock, sessionDayLabel } from '../api/sessions';
import { photoImageUrl } from '../api/photos';
import { useAllPhotos, useDeletePhoto } from '../hooks/usePhotos';
import { useMessages, type Messages } from '../i18n/messages';
import { intlTag, useLocale } from '../i18n/locale';
import { PhotoSaveButton } from '../components/photos/PhotoSaveButton';
import { formatResolution } from '../components/photos/photoView';
import { formatBytes } from '../utils/formatBytes';
import type { ExecRunRecord, MemoryL2Entry } from '../types/api';
import { ASIDE_WIDTH, useUiLayout } from '../store/uiLayout';
import { useDragResize } from '../hooks/useDragResize';
import { ResizeHandle } from '../layout/ResizeHandle';
import { PageFrame } from '../layout/PageFrame';
import { LoadError, PageLoading } from '../components/LoadState';
import { ACCENT, BG_CONTAINER, BORDER_SUBTLE, FONT_UTILITY, RADIUS_BASE, SURFACE_SUBTLE, TEXT_SECONDARY } from '../theme/tokens';
import { memoryKindLabel } from '../utils/memoryKinds';

type Kind = 'all' | 'artifact' | 'note' | 'run' | 'photo';

interface Item {
  id: string;
  kind: 'artifact' | 'note' | 'run' | string;
  title: string;
  preview: string;
  createdAt: number;
  taskId?: string;
  body?: string;
  /** kind=photo：照片本体（卡片缩略图 / 详情原图）。 */
  photo?: PhotoInfo;
}

/** 卡片缩略图宽高比（宽度随网格列宽，object-fit:cover 裁边居中）：16:10 让竖拍照片也不至于被裁成一条细带。 */
const PHOTO_CARD_ASPECT = '16 / 10';

/** 照片 → 成果条目（标题 = 「HH:MM 的照片」，预览 = 分辨率 · 大小）。 */
export function photoItems(photos: readonly PhotoInfo[], words: Messages['photos']): Item[] {
  return photos.map((photo) => ({
    id: `photo-${photo.id}`,
    kind: 'photo',
    title: words.artifacts.title(formatClock(photo.createdAt)),
    preview: `${formatResolution(photo)} · ${formatBytes(photo.bytes)}`,
    createdAt: photo.createdAt,
    photo,
  }));
}

function toItems(l2: MemoryL2Entry[], runs: ExecRunRecord[], photos: Item[] = [], notExited = ''): Item[] {
  const memoryItems: Item[] = l2
    .filter((entry) => entry.kind === 'artifact' || entry.kind === 'note')
    .map((entry) => ({ id: entry.id, kind: entry.kind, title: entry.title, preview: entry.preview, createdAt: entry.createdAt, ...(entry.taskId !== null ? { taskId: entry.taskId } : {}) }));
  const runItems: Item[] = runs.map((run) => ({
    id: `run-${run.id}`,
    kind: 'run',
    title: run.cmd,
    preview: run.outputHead.slice(0, 160),
    createdAt: run.createdAt,
    taskId: run.taskId,
    body: `${run.outputHead}${run.exitCode !== null ? `\n\n[exit ${run.exitCode} · ${run.durationMs} ms · ${run.driver}]` : `\n\n${notExited}`}`,
  }));
  return [...memoryItems, ...runItems, ...photos].sort((a, b) => b.createdAt - a.createdAt);
}

export default function ArtifactsPage() {
  const navigate = useNavigate();
  const messages = useMessages();
  const locale = useLocale();
  const words = messages.artifacts;
  const kindLabels = messages.memory.kinds;
  const photoWords = messages.photos;
  /** 类别名：照片走照片文案，其余走记忆页 / 成果页共用的 memory.kinds（utils/memoryKinds）。 */
  const kindLabel = (value: string): string => (value === 'photo' ? photoWords.kind : memoryKindLabel(kindLabels, value));
  const [params, setParams] = useSearchParams();
  const [kind, setKind] = useState<Kind>('all');
  const [query, setQuery] = useState('');
  const memory = useQuery({ queryKey: ['memory'], queryFn: fetchMemory, retry: false, refetchInterval: 15_000 });
  const runs = useQuery({ queryKey: ['executor', 'runs', 100], queryFn: () => fetchExecutorRuns(100), retry: false });
  const search = useQuery({ queryKey: ['memory', 'search', query], queryFn: () => searchMemory(query, 20), enabled: query.trim().length > 0, retry: false });
  // 照片（前台 take_photo）：拍好时 photo.taken 失效刷新；接口不可用（老服务端 / 功能没开过）就当没有照片
  const photos = useAllPhotos();
  const removePhoto = useDeletePhoto();
  const focus = params.get('focus');
  // 记忆类工件（artifact/note）按需拉全文；命令输出本地已有 outputHead
  
  const asideWidth = useUiLayout((state) => state.asideWidth);
  const setLayout = useUiLayout((state) => state.set);
  const resize = useDragResize({ value: asideWidth, min: ASIDE_WIDTH.min, max: ASIDE_WIDTH.max, axis: 'x', invert: true, onChange: (next) => setLayout('asideWidth', next), onDoubleClick: () => setLayout('asideWidth', ASIDE_WIDTH.initial) });

  const items = useMemo(
    () => toItems(memory.data?.l2 ?? [], runs.data ?? [], photoItems(photos.data ?? [], photoWords), words.runNotExited),
    [memory.data, runs.data, photos.data, photoWords, words.runNotExited],
  );
  const visible = useMemo(() => {
    let list = items;
    if (kind !== 'all') list = list.filter((item) => item.kind === kind);
    if (query.trim() !== '' && search.data !== undefined) {
      const hitIds = new Set(search.data.hits.map((hit) => hit.id));
      list = list.filter((item) => hitIds.has(item.id) || item.title.includes(query) || item.preview.includes(query));
    }
    return list;
  }, [items, kind, query, search.data]);
  const selected = focus !== null ? items.find((item) => item.id === focus) : undefined;
  // 记忆类工件（artifact/note）按需取全文；命令输出本地已有 outputHead
  const detail = useQuery({ queryKey: ['memory', 'l2', focus], queryFn: () => fetchMemoryL2(focus as string), enabled: selected !== undefined && selected.kind !== 'run' && selected.kind !== 'photo', retry: false });
  const counts = { artifact: items.filter((item) => item.kind === 'artifact').length, note: items.filter((item) => item.kind === 'note').length, run: items.filter((item) => item.kind === 'run').length, photo: items.filter((item) => item.kind === 'photo').length };

  if (memory.isLoading) return <PageLoading />;
  if (memory.error) return <LoadError title={messages.shell.nav.artifacts} error={memory.error} onRetry={() => void memory.refetch()} />;

  const days: Array<{ label: string; items: Item[] }> = [];
  for (const item of visible) {
    const label = sessionDayLabel(item.createdAt);
    const day = days.find((entry) => entry.label === label);
    if (day !== undefined) day.items.push(item);
    else days.push({ label, items: [item] });
  }

  return (
    <div style={{ display: 'flex', height: '100%', minHeight: 0 }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <PageFrame
          title={messages.shell.nav.artifacts}
          description={words.description}
          actions={
            <>
              <Input allowClear size="small" prefix={<SearchOutlined />} placeholder={words.searchPlaceholder} value={query} onChange={(event) => setQuery(event.target.value)} style={{ width: 220 }} />
              <Segmented
                size="small"
                value={kind}
                onChange={(value) => setKind(value as Kind)}
                options={[
                  { value: 'all', label: words.all(items.length) },
                  { value: 'artifact', label: `${kindLabels.artifact} ${counts.artifact}` },
                  { value: 'note', label: `${kindLabels.note} ${counts.note}` },
                  { value: 'run', label: `${kindLabels.run} ${counts.run}` },
                  // 照片：有过才出这个筛选项（功能默认关，没拍过照的人不多看一个空类别）；正筛着照片时删光了也留着
                  ...(counts.photo > 0 || kind === 'photo' ? [{ value: 'photo', label: photoWords.artifacts.filter(counts.photo) }] : []),
                ]}
              />
            </>
          }
        >
          {days.length === 0 ? (
            // 有什么、按什么归档由副标题交代，空状态只说「没有」+ 下一步；筛选 / 搜索下为空另给一句
            <Typography.Text type="secondary">{items.length === 0 ? words.empty : words.emptyFiltered}</Typography.Text>
          ) : (
            days.map((day) => (
              <div key={day.label} style={{ marginBottom: 16 }}>
                <div style={{ fontSize: 11, color: TEXT_SECONDARY, marginBottom: 8 }}>{day.label}</div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))', gap: 12 }}>
                  {day.items.map((item) => (
                    <div
                      key={item.id}
                      role="button"
                      tabIndex={0}
                      onClick={() => setParams({ focus: item.id })}
                      className="cpm-card"
                      style={{ background: BG_CONTAINER, border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 14, padding: '12px 14px', cursor: 'pointer', boxShadow: focus === item.id ? `0 0 0 2px ${ACCENT}` : undefined }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6 }}>
                        <Tag style={{ marginInlineEnd: 0, fontSize: 11 }}>{kindLabel(item.kind)}</Tag>
                        <span style={{ fontFamily: FONT_UTILITY, fontSize: 11, color: TEXT_SECONDARY }}>{formatClock(item.createdAt)}</span>
                      </div>
                      {item.photo !== undefined ? (
                        // 照片卡：缩略图铺满卡宽（等高裁边居中，网格里各卡对齐）+ 一行分辨率 · 大小
                        <>
                          <img
                            src={photoImageUrl(item.photo.id)}
                            alt={item.title}
                            loading="lazy"
                            draggable={false}
                            style={{ display: 'block', width: '100%', aspectRatio: PHOTO_CARD_ASPECT, objectFit: 'cover', borderRadius: RADIUS_BASE - 2, background: SURFACE_SUBTLE }}
                          />
                          <div style={{ marginTop: 8, fontSize: 11, color: TEXT_SECONDARY, fontFamily: FONT_UTILITY }}>{item.preview}</div>
                        </>
                      ) : (
                        <>
                          <div style={{ fontWeight: 600, marginBottom: 6, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: item.kind === 'run' ? FONT_UTILITY : undefined, fontSize: item.kind === 'run' ? 12 : 13 }}>
                            {item.kind === 'run' ? `$ ${item.title}` : item.title}
                          </div>
                          <div style={{ fontSize: 12, color: TEXT_SECONDARY, lineHeight: 1.6, maxHeight: 58, overflow: 'hidden', whiteSpace: 'pre-wrap', fontFamily: item.kind === 'run' ? FONT_UTILITY : undefined }}>{item.preview}</div>
                          {item.taskId !== undefined && (
                            <div style={{ fontSize: 11, color: TEXT_SECONDARY, marginTop: 8 }}>
                              <span style={{ fontFamily: FONT_UTILITY }}>{words.taskRef(item.taskId.slice(0, 12))}</span>
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            ))
          )}
        </PageFrame>
      </div>
      {selected !== undefined && (
        <>
          <ResizeHandle axis="x" dragging={resize.dragging} label={words.resizeHandle} onMouseDown={resize.handleProps.onMouseDown} onDoubleClick={resize.handleProps.onDoubleClick} />
          <aside style={{ width: resize.size, flex: 'none', borderLeft: `1px solid ${BORDER_SUBTLE}`, background: BG_CONTAINER, display: 'flex', flexDirection: 'column', minWidth: 0 }}>
            <div style={{ height: 52, display: 'flex', alignItems: 'center', gap: 8, padding: '0 14px', borderBottom: `1px solid ${BORDER_SUBTLE}`, flex: 'none' }}>
              <Typography.Text strong ellipsis style={{ flex: 1 }}>
                {selected.title}
              </Typography.Text>
              <Button type="text" size="small" icon={<CloseOutlined />} aria-label={words.closeDetail} onClick={() => setParams({})} />
            </div>
            {selected.photo !== undefined ? (
              <PhotoDetail
                photo={selected.photo}
                deleting={removePhoto.isPending}
                onOpenSession={(sessionId) => navigate(`/sessions/${encodeURIComponent(sessionId)}`)}
                onDelete={(photo) =>
                  removePhoto
                    .mutateAsync(photo.id)
                    .then(() => {
                      void message.success(photoWords.deletedToast);
                      setParams({});
                    })
                    .catch((error: unknown) => void message.error(photoWords.deleteFailed(error instanceof Error ? error.message : String(error))))
                }
              />
            ) : (
              <div style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 12, overflowY: 'auto', flex: 1, minHeight: 0 }}>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <Tag style={{ marginInlineEnd: 0 }}>{kindLabel(selected.kind)}</Tag>
                  <Tag style={{ marginInlineEnd: 0, fontFamily: FONT_UTILITY }}>{new Date(selected.createdAt).toLocaleString(intlTag(locale), { hour12: false })}</Tag>
                  {detail.data !== undefined && <Tag style={{ marginInlineEnd: 0, fontFamily: FONT_UTILITY }}>{detail.data.bytes} B</Tag>}
                </div>
                <pre style={{ margin: 0, fontFamily: selected.kind === 'run' ? FONT_UTILITY : 'inherit', fontSize: selected.kind === 'run' ? 11.5 : 13, lineHeight: 1.6, background: SURFACE_SUBTLE, borderRadius: 8, padding: '10px 12px', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                  {selected.body ?? detail.data?.body ?? selected.preview}
                  {selected.body === undefined && detail.isLoading && (
                    <Typography.Text type="secondary" style={{ display: 'block', marginTop: 8, fontSize: 11 }}>
                      {words.loadingBody}
                    </Typography.Text>
                  )}
                  {selected.body === undefined && detail.error !== null && (
                    <Typography.Text type="secondary" style={{ display: 'block', marginTop: 8, fontSize: 11 }}>
                      {words.bodyUnavailable}
                    </Typography.Text>
                  )}
                </pre>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {selected.taskId !== undefined && !selected.taskId.startsWith('agent-') && (
                    <Button size="small" icon={<FileTextOutlined />} onClick={() => navigate(`/tasks/${selected.taskId}`)}>
                      {messages.replay.tasks.open}
                    </Button>
                  )}
                </div>
              </div>
            )}
          </aside>
        </>
      )}
    </div>
  );
}

/**
 * 照片详情（成果页右栏）：原图按栏宽等比铺开（竖拍限高、居中，点开 antd 预览看原尺寸）→ 事实行（拍摄时间 / 分辨率 / 大小）
 * → 操作行（保存 / 打开所在会话 / 删除——删除二次确认，危险色收在最右）。
 */
function PhotoDetail({ photo, deleting, onDelete, onOpenSession }: { photo: PhotoInfo; deleting: boolean; onDelete(photo: PhotoInfo): Promise<void>; onOpenSession(sessionId: string): void }) {
  const words = useMessages().photos;
  const takenAt = `${sessionDayLabel(photo.createdAt)} ${formatClock(photo.createdAt)}`;
  const facts: Array<[string, string]> = [
    [words.artifacts.takenAt, takenAt],
    [words.artifacts.resolution, formatResolution(photo)],
    [words.artifacts.size, formatBytes(photo.bytes)],
  ];
  return (
    <div style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 14, overflowY: 'auto', flex: 1, minHeight: 0 }}>
      <div style={{ borderRadius: RADIUS_BASE, overflow: 'hidden', border: `1px solid ${BORDER_SUBTLE}`, background: SURFACE_SUBTLE, display: 'flex', justifyContent: 'center' }}>
        <Image
          key={photo.id}
          src={photoImageUrl(photo.id)}
          alt={words.alt(takenAt)}
          width="100%"
          draggable={false}
          style={{ display: 'block', maxHeight: '60vh', objectFit: 'contain' }}
        />
      </div>
      <dl style={{ margin: 0, display: 'grid', gridTemplateColumns: 'auto 1fr', columnGap: 16, rowGap: 6, fontSize: 12 }}>
        {facts.map(([label, value]) => (
          <div key={label} style={{ display: 'contents' }}>
            <dt style={{ color: TEXT_SECONDARY }}>{label}</dt>
            <dd style={{ margin: 0, fontFamily: FONT_UTILITY, fontSize: 11.5 }}>{value}</dd>
          </div>
        ))}
      </dl>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        <PhotoSaveButton photo={photo} />
        {photo.sessionId !== undefined && (
          <Button size="small" icon={<MessageOutlined />} onClick={() => onOpenSession(photo.sessionId as string)}>
            {words.artifacts.openSession}
          </Button>
        )}
        <span style={{ flex: 1 }} />
        <Popconfirm
          title={words.deleteConfirm}
          description={words.deleteConfirmHint}
          okText={words.deleteOk}
          cancelText={words.deleteCancel}
          okButtonProps={{ danger: true, loading: deleting }}
          onConfirm={() => onDelete(photo)}
        >
          <Button size="small" danger type="text" icon={<DeleteOutlined />} loading={deleting}>
            {words.delete}
          </Button>
        </Popconfirm>
      </div>
    </div>
  );
}
