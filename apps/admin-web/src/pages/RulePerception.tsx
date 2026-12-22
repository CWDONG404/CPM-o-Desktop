/**
 * 自动化页「唤醒与人脸」页签（pages/RulesPage）：唤醒词 / 人脸引擎状态 + 人脸注册（API: /api/v1/perception/*）。
 * 人脸库的人员列表同时供新建规则抽屉的「触发人」下拉用（fetchFacePersons / PERSONS_QUERY_KEY）。
 *
 * 引擎状态卡（文案 m.automation.perception，状态码由 perceptionStatusModel 给）：
 * - 引擎三态标签：已就绪 / 已降级 / 已关闭——「已就绪」只表示模型加载好、可以接声音，不代表有人在听；
 * - 唤醒词行：当前唤醒词（perception.keywords）+「修改」落本页设置抽屉的该字段；桌面版说明模型随应用自带；
 * - 「喊名字开始对话」区块（pet.wakeToTalk，默认关）：行内开关（与 设置 › 桌宠 同一配置项、同一条写入路径；配置文件锁住时禁用、
 *   悬停说明由哪个文件提供）+ 此刻有没有在听（GET /perception/status 的 wakeFeed.armed，4 秒一刷）+ 什么时候才听；
 *   服务端没有 pet 配置面（旧版）时不出这块；
 * - 缺模型：桌面版不给下载命令（唤醒词模型随包、重启补齐；人脸模型因许可不随包），源码运行才给开发者可复制的下载命令；
 * 阈值与迟滞参数在本页「设置」抽屉的「唤醒与人脸检测」组（链接打开抽屉并落到 perception，X2）。
 * 人脸注册卡的文字仍写在页面里（旧代码，整页迁移另记）。
 */
import { useState, type CSSProperties, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { DeleteOutlined, PlusOutlined, UserAddOutlined } from '@ant-design/icons';
import { Alert, Button, Col, Input, Popconfirm, Row, Space, Spin, Switch, Table, Tag, Tooltip, Typography, Upload, message } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import type { UploadFile } from 'antd/es/upload/interface';
import { apiDelete, apiGet, apiPost } from '../api/http';
import { SectionCard } from '../components/SectionCard';
import { fileLockHint } from '../components/ConfigForm';
import { FeatureSettingsLink } from '../components/settings/feature/FeatureSettingsLink';
import { PET_NAMESPACE, createPetDeps, describeError, petVisibility, readPetConfig } from '../components/settings/PetPanel';
import { useAppInfo } from '../desktop/useAppInfo';
import { useConfig } from '../hooks/useConfig';
import { useMessages, type Messages } from '../i18n/messages';
import { BORDER_SUBTLE, FONT_UTILITY, RADIUS_BASE, STATUS_OK, STATUS_WARNING, TEXT_SECONDARY, TEXT_TERTIARY } from '../theme/tokens';
import type { ConfigNamespaceDescriptor } from '../types/api';
import {
  engineNote,
  engineTone,
  fieldValue,
  readKeywords,
  wakeTalkShowsConditions,
  wakeTalkState,
  wakeTalkTone,
  type PerceptionEngineStatusView,
  type PerceptionStatusView,
  type WakeTalkTone,
} from './perceptionStatusModel';

export type { PerceptionEngineStatusView, PerceptionStatusView } from './perceptionStatusModel';

const mono = { fontFamily: FONT_UTILITY, fontSize: 12 } as const;

export type PerceptionText = Messages['automation']['perception'];

export interface FacePersonView {
  personId: string;
  name: string;
  sampleCount: number;
  createdAt: number;
}

export const PERSONS_QUERY_KEY = ['perception-persons'] as const;
const STATUS_QUERY_KEY = ['perception-status'] as const;
/** 引擎状态 / 有没有在听的刷新间隔（页面在前台时；桌宠武装与否随时会变）。 */
export const PERCEPTION_STATUS_REFRESH_MS = 4_000;
/** 感知模型下载脚本（项目根目录执行；只给源码运行的开发者看，桌面版模型随包）。 */
export const DOWNLOAD_MODELS_COMMAND = 'node scripts/download-models.mjs';
/** 「喊名字开始对话」的配置键（pet 面）。 */
export const WAKE_TO_TALK_KEY = 'wakeToTalk';
/** 配置查询的根键（与 hooks/useConfig 一致；按前缀失效 = pet 面 + 注册表一起重拉，设置页同步）。 */
const CONFIG_QUERY_ROOT = ['config'] as const;

const fetchPerceptionStatus = (): Promise<PerceptionStatusView> => apiGet('/perception/status');
export const fetchFacePersons = (): Promise<FacePersonView[]> => apiGet('/perception/persons');
const registerFacePerson = (payload: { name: string; images: string[] }): Promise<FacePersonView> => apiPost('/perception/persons', payload);
const deleteFacePerson = (personId: string): Promise<{ personId: string; deleted: boolean }> =>
  apiDelete(`/perception/persons/${encodeURIComponent(personId)}`);

/** 上传前缩到这个长边（SCRFD 检测 640 输入足够；手机原图几 MB 会撞请求体上限）。 */
const FACE_IMAGE_MAX_EDGE = 1024;
const FACE_IMAGE_JPEG_QUALITY = 0.9;

/** File → 缩放后 JPEG base64（去掉 dataURL 前缀，后端直接 Buffer.from(base64)）。 */
const fileToBase64 = (file: File): Promise<string> =>
  new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const scale = Math.min(1, FACE_IMAGE_MAX_EDGE / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      const context = canvas.getContext('2d');
      if (context === null) {
        reject(new Error(`读取 ${file.name} 失败（canvas 不可用）`));
        return;
      }
      context.drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL('image/jpeg', FACE_IMAGE_JPEG_QUALITY).replace(/^data:[^,]*,/, ''));
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error(`读取 ${file.name} 失败（不是可解码的图片）`));
    };
    img.src = url;
  });

const TAG_COLOR = { ready: 'green', degraded: 'orange', off: undefined, unavailable: undefined } as const;
const smallText: CSSProperties = { fontSize: 12 };

/** 引擎行下面的说明（模型来源 / 缺模型 / 关着去哪开 / 失败原因）。 */
function EngineNoteLine({ engine, status, desktop, text, where }: { engine: 'kws' | 'face'; status: PerceptionEngineStatusView; desktop: boolean; text: PerceptionText; where: string }) {
  const note = engineNote(engine, status, desktop);
  switch (note.kind) {
    case 'none':
      return null;
    case 'bundled':
      return (
        <Typography.Text type="secondary" className="cpm-perception-bundled" style={smallText}>
          {text.modelBundled}
        </Typography.Text>
      );
    case 'turnOn':
      return (
        <Typography.Text type="secondary" style={smallText}>
          {text.turnOnIn}
          <FeatureSettingsLink namespace="perception" field={engine === 'kws' ? 'kwsEnabled' : 'faceEnabled'}>
            {where}
          </FeatureSettingsLink>
        </Typography.Text>
      );
    case 'failed':
      return (
        <Typography.Text type="warning" style={smallText}>
          {text.failed(note.detail)}
        </Typography.Text>
      );
    case 'missingDesktop':
      return (
        // 唤醒词缺模型是异常（随包带、启动补齐）→ 警示色；人脸缺模型是桌面版常态（因许可不随包）→ 次要色
        <Typography.Text type={engine === 'kws' ? 'warning' : 'secondary'} className="cpm-perception-missing" style={smallText}>
          {engine === 'kws' ? text.missingDesktopKws(text.list(note.missing)) : text.missingDesktopFace}
        </Typography.Text>
      );
    case 'missingDev':
      return (
        <div className="cpm-perception-missing" style={smallText}>
          <Typography.Text type="warning" style={smallText}>
            {text.missingDev(text.list(note.missing))}
          </Typography.Text>
          <div style={{ marginTop: 4 }}>
            <Typography.Text code copyable style={mono}>
              {DOWNLOAD_MODELS_COMMAND}
            </Typography.Text>
          </div>
        </div>
      );
  }
}

export interface EngineStatusLineProps {
  engine: 'kws' | 'face';
  status: PerceptionEngineStatusView;
  /** 文案（m.automation.perception）与「本页设置」入口名（m.pageSettings.where.perception）：纯 props，单测直接渲染。 */
  text: PerceptionText;
  where: string;
  desktop?: boolean;
  children?: ReactNode;
}

/** 单个引擎：名称 + 状态标签，下面是调用方给的附加行（唤醒词行等），再下面一句说明。 */
export function EngineStatusLine({ engine, status, text, where, desktop = false, children }: EngineStatusLineProps) {
  const tone = engineTone(engine, status, desktop);
  return (
    <div className="cpm-perception-engine" data-engine={engine} data-tone={tone} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <Typography.Text strong>{text.engine[engine]}</Typography.Text>
        <Tag color={TAG_COLOR[tone]} style={{ marginInlineEnd: 0 }}>
          {text.state[tone]}
        </Tag>
      </div>
      {children}
      <EngineNoteLine engine={engine} status={status} desktop={desktop} text={text} where={where} />
    </div>
  );
}

/** 唤醒词行：「唤醒词  「小助手」  修改」。 */
function KeywordsLine({ keywords, text }: { keywords: string[]; text: PerceptionText }) {
  return (
    <div className="cpm-perception-keywords" style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', fontSize: 13 }}>
      <span style={{ color: TEXT_SECONDARY }}>{text.keywordsLabel}</span>
      <Typography.Text>{keywords.length > 0 ? text.list(keywords.map(text.quote)) : text.keywordsEmpty}</Typography.Text>
      <FeatureSettingsLink namespace="perception" field="keywords" style={{ fontSize: 12 }}>
        {text.editKeywords}
      </FeatureSettingsLink>
    </div>
  );
}

const DOT_COLOR: Record<WakeTalkTone, string> = { ok: STATUS_OK, warning: STATUS_WARNING, neutral: TEXT_TERTIARY };

/** 「喊名字开始对话」区块要的数据（容器从 pet 配置 + 状态接口拼；单测直接造）。 */
export interface WakeTalkBlockProps {
  text: PerceptionText;
  keywords: string[];
  /** pet.wakeToTalk（写入在路上时 = 目标值）。 */
  enabled: boolean;
  kwsRunning: boolean;
  petVisible: boolean;
  armed: boolean | undefined;
  /** 桌面客户端里（有桌宠窗口）。 */
  desktop: boolean;
  /** 配置文件锁住时的说明（有 = 开关禁用）。 */
  lock?: string;
  busy?: boolean;
  onToggle?(next: boolean): void;
}

export function WakeTalkBlock({ text, keywords, enabled, kwsRunning, petVisible, armed, desktop, lock, busy = false, onToggle }: WakeTalkBlockProps) {
  const words = keywords.length > 0 ? text.either(keywords.map(text.quote)) : text.wake.anyWakeWord;
  const state = wakeTalkState({ wakeToTalk: enabled, kwsRunning, petVisible, armed });
  const tone = wakeTalkTone(state);
  const sentence =
    state === 'listening'
      ? text.wake.listening(words)
      : state === 'off'
        ? text.wake.off(words)
        : state === 'unknown'
          ? text.wake.unknown(words)
          : text.wake[state];
  const hints: string[] = [];
  if (state === 'off') hints.push(text.wake.offHint);
  if (wakeTalkShowsConditions(state)) {
    hints.push(text.wake.conditions);
    if (!desktop) hints.push(text.wake.browserHint);
  }
  const locked = lock !== undefined;
  const control = (
    <Switch
      size="small"
      className="cpm-wake-to-talk-switch"
      checked={enabled}
      loading={busy}
      disabled={locked}
      aria-label={text.wake.title}
      onChange={(next) => onToggle?.(next)}
    />
  );
  return (
    <div
      className="cpm-wake-to-talk"
      data-state={state}
      style={{ border: `1px solid ${BORDER_SUBTLE}`, borderRadius: RADIUS_BASE, padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 6 }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <Typography.Text strong style={{ fontSize: 13 }}>
          {text.wake.title}
        </Typography.Text>
        {locked ? (
          // Tooltip 包一层 span：禁用的开关不发鼠标事件，锁定说明挂在外层才看得到
          <Tooltip title={<span style={{ whiteSpace: 'pre-line' }}>{lock}</span>}>
            <span className="cpm-wake-to-talk-lock" style={{ display: 'inline-flex' }}>
              {control}
            </span>
          </Tooltip>
        ) : (
          control
        )}
      </div>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, fontSize: 13 }}>
        <span aria-hidden style={{ width: 7, height: 7, borderRadius: '50%', background: DOT_COLOR[tone], flex: 'none', transform: 'translateY(-1px)' }} />
        <span className="cpm-wake-to-talk-status">{sentence}</span>
      </div>
      {hints.map((hint) => (
        <Typography.Text key={hint} type="secondary" style={{ ...smallText, paddingInlineStart: 15 }}>
          {hint}
        </Typography.Text>
      ))}
    </div>
  );
}

/** 卡片正文（纯 props；容器拼数据，单测直接渲染）。 */
export interface PerceptionStatusBodyProps {
  text: PerceptionText;
  /** 「本页设置」入口名（m.pageSettings.where.perception）。 */
  where: string;
  status: PerceptionStatusView;
  desktop: boolean;
  keywords: string[];
  /** 「喊名字开始对话」区块（undefined = 服务端没有 pet 配置面 / 还没读到，不出）。 */
  wake?: Omit<WakeTalkBlockProps, 'text' | 'keywords' | 'kwsRunning' | 'armed' | 'desktop'>;
}

export function PerceptionStatusBody({ text, where, status, desktop, keywords, wake }: PerceptionStatusBodyProps) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <EngineStatusLine engine="kws" status={status.kws} text={text} where={where} desktop={desktop}>
        <KeywordsLine keywords={keywords} text={text} />
      </EngineStatusLine>
      {wake !== undefined && <WakeTalkBlock text={text} keywords={keywords} kwsRunning={status.kws.running} armed={status.wakeFeed?.armed} desktop={desktop} {...wake} />}
      <EngineStatusLine engine="face" status={status.face} text={text} where={where} desktop={desktop} />
      <Typography.Text type="secondary" style={smallText}>
        {text.gallery(status.galleryCount)}
        {/* 链接与尾字不拆行（窄栏里「调整」的「整」曾被单独挤到下一行） */}
        <span style={{ whiteSpace: 'nowrap' }}>
          <FeatureSettingsLink namespace="perception">{where}</FeatureSettingsLink>
          {text.galleryAfter}
        </span>
      </Typography.Text>
    </div>
  );
}

/** 「喊名字开始对话」开关：读 pet 配置 + 写入（与 设置 › 桌宠 同一配置项、同一条写入路径）。 */
function useWakeToTalkControl(text: PerceptionText): PerceptionStatusBodyProps['wake'] {
  const queryClient = useQueryClient();
  const config = useConfig(PET_NAMESPACE);
  const [pending, setPending] = useState<boolean | null>(null);
  const descriptor: ConfigNamespaceDescriptor | undefined = config.data;
  const current = fieldValue(descriptor, WAKE_TO_TALK_KEY);
  // 旧服务端没有这个配置项 / 还没读到：不出这块
  if (typeof current !== 'boolean') return undefined;
  const lock = fileLockHint(descriptor, [WAKE_TO_TALK_KEY]);
  const deps = createPetDeps(() =>
    Promise.all([queryClient.invalidateQueries({ queryKey: CONFIG_QUERY_ROOT }), queryClient.invalidateQueries({ queryKey: STATUS_QUERY_KEY })]),
  );
  const onToggle = (next: boolean): void => {
    if (pending !== null || lock !== undefined) return;
    setPending(next);
    deps
      .save({ [WAKE_TO_TALK_KEY]: next })
      .then(() => deps.refresh().catch(() => undefined))
      .catch((error: unknown) => void message.error(text.wake.toggleFailed(describeError(error))))
      .finally(() => setPending(null));
  };
  return {
    enabled: pending ?? current,
    petVisible: petVisibility(readPetConfig(descriptor)) === 'shown',
    busy: pending !== null,
    ...(lock !== undefined ? { lock } : {}),
    onToggle,
  };
}

/** 引擎状态卡：唤醒词 / 人脸引擎三态 +「喊名字开始对话」+ 模型来源 / 缺模型指引 + 人脸库人数。 */
function PerceptionStatusCard() {
  const m = useMessages();
  const text = m.automation.perception;
  const desktop = useAppInfo().data?.desktop === true;
  const statusQuery = useQuery({ queryKey: STATUS_QUERY_KEY, queryFn: fetchPerceptionStatus, retry: false, refetchInterval: PERCEPTION_STATUS_REFRESH_MS });
  const perceptionConfig = useConfig('perception');
  const keywords = readKeywords(perceptionConfig.data);
  const wake = useWakeToTalkControl(text);
  return (
    // 卡头不放右侧说明：窄栏 / 英文下 antd Card 头部的 extra 不收缩，会把标题挤成零宽（截图评审发现）
    <SectionCard title={text.title} style={{ height: '100%' }}>
      {statusQuery.isLoading && <Spin size="small" />}
      {statusQuery.error != null && <Alert type="info" showIcon message={text.notWired} description={text.notWiredDetail} />}
      {statusQuery.data !== undefined && (
        <PerceptionStatusBody
          text={text}
          where={m.pageSettings.where.perception}
          status={statusQuery.data}
          desktop={desktop}
          keywords={keywords}
          {...(wake !== undefined ? { wake } : {})}
        />
      )}
    </SectionCard>
  );
}

/** 人脸注册：上传 1-3 张照片 → 注册 person（均值嵌入）；列表 + 删除。 */
function FaceRegisterCard() {
  const queryClient = useQueryClient();
  const personsQuery = useQuery({ queryKey: PERSONS_QUERY_KEY, queryFn: fetchFacePersons, retry: false });
  const [name, setName] = useState('');
  const [fileList, setFileList] = useState<UploadFile[]>([]);

  const invalidate = (): void => {
    void queryClient.invalidateQueries({ queryKey: PERSONS_QUERY_KEY });
    void queryClient.invalidateQueries({ queryKey: STATUS_QUERY_KEY });
  };

  const registerMutation = useMutation({
    mutationFn: async () => {
      const files = fileList.map((item) => item.originFileObj).filter((file): file is NonNullable<typeof file> => file !== undefined && file !== null);
      const images = await Promise.all(files.map((file) => fileToBase64(file)));
      return registerFacePerson({ name: name.trim(), images });
    },
    onSuccess: (person) => {
      message.success(`已注册 ${person.name}（${person.sampleCount} 张照片求均值）`);
      setName('');
      setFileList([]);
      invalidate();
    },
    onError: (error) => message.error(`注册失败：${error instanceof Error ? error.message : String(error)}`),
  });

  const deleteMutation = useMutation({
    mutationFn: deleteFacePerson,
    onSuccess: () => {
      message.success('已删除');
      invalidate();
    },
    onError: (error) => message.error(`删除失败：${error instanceof Error ? error.message : String(error)}`),
  });

  const personColumns: ColumnsType<FacePersonView> = [
    { title: '姓名', dataIndex: 'name' },
    { title: 'person_id', dataIndex: 'personId', render: (id: string) => <code style={mono}>{id}</code> },
    { title: '照片', dataIndex: 'sampleCount', width: 60, align: 'right', render: (n: number) => <span style={mono}>{n}</span> },
    { title: '注册时间', dataIndex: 'createdAt', width: 110, render: (ts: number) => <span style={mono}>{new Date(ts).toLocaleDateString()}</span> },
    {
      title: '',
      key: 'ops',
      width: 50,
      render: (_, person) => (
        <Popconfirm title={`删除 ${person.name}？`} okText="删除" okButtonProps={{ danger: true }} onConfirm={() => deleteMutation.mutate(person.personId)}>
          <Button size="small" type="text" danger icon={<DeleteOutlined />} aria-label={`删除 ${person.name}`} />
        </Popconfirm>
      ),
    },
  ];

  const canSubmit = name.trim() !== '' && fileList.length >= 1 && fileList.length <= 3;

  return (
    <SectionCard title="人脸注册" hint="注册后，人脸规则可以选这个人当触发人" style={{ height: '100%' }}>
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        <Space.Compact style={{ width: '100%' }}>
          <Input placeholder="姓名（如：张三）" value={name} onChange={(event) => setName(event.target.value)} maxLength={32} />
          <Button type="primary" icon={<UserAddOutlined />} loading={registerMutation.isPending} disabled={!canSubmit} onClick={() => registerMutation.mutate()}>
            注册
          </Button>
        </Space.Compact>
        <Upload
          listType="picture-card"
          accept="image/jpeg,image/png"
          fileList={fileList}
          maxCount={3}
          beforeUpload={() => false /* 不自动上传：提交时转 base64 走注册接口 */}
          onChange={({ fileList: next }) => setFileList(next.slice(0, 3))}
        >
          {fileList.length < 3 && (
            <div>
              <PlusOutlined />
              <div style={{ marginTop: 4, fontSize: 12 }}>1-3 张照片</div>
            </div>
          )}
        </Upload>
        {personsQuery.error != null ? (
          <Alert type="info" showIcon message="人脸库接口未接入" />
        ) : (
          <Table<FacePersonView>
            rowKey="personId"
            size="small"
            columns={personColumns}
            dataSource={personsQuery.data ?? []}
            loading={personsQuery.isLoading}
            pagination={false}
            locale={{ emptyText: '还没有注册的人——上传照片注册后，人脸规则就能选这个人触发' }}
          />
        )}
      </Space>
    </SectionCard>
  );
}

/** 「唤醒与人脸」页签正文：左引擎状态、右人脸注册。 */
export function PerceptionTab() {
  return (
    <Row gutter={16}>
      <Col xs={24} lg={10}>
        <PerceptionStatusCard />
      </Col>
      <Col xs={24} lg={14}>
        <FaceRegisterCard />
      </Col>
    </Row>
  );
}
