/**
 * 「chat」面里语音栏的文案（zh-CN 基准；从 chat.ts 拆出，chat.voiceBar 照旧）：底部语音栏（chat/VoiceBar）+ 时间轴。
 * 其它语言文件结构必须与之一致。
 */
/** 底部语音栏 + 时间轴。 */
export const voiceBar = {
  resizeTimeline: '拖拽调整时间轴高度',
  recentWindow: '最近 60 秒 · 每格一个 unit',
  /** `第 12 拍 · 说话`（第二段是 theme/tokens.LANE_LABELS 的泳道名）。 */
  beat: (index: number, lane: string): string => `第 ${index} 拍 · ${lane}`,
  waitingFirstBeat: '等待首拍',
  collapseToSingle: '收起为单行',
  expandTracks: '展开五轨',
  collapseTimeline: '收起时间轴',
  expandTimeline: '展开五轨时间轴',
  /** 五轨图例。 */
  legend: {
    camera: '摄像头',
    screen: '屏幕共享',
    screenCamera: '屏幕+摄像头',
    voiced: '有声',
    soft: '弱声',
    delegate: '交给后台',
    backfill: '后台交回',
    speak: '口播',
    think: '思考',
  },
  /** 「第 N 拍 · <泳道>」里的泳道名（键 = unit lane 标识）。 */
  lanes: {
    listen: '聆听',
    speak: '说话',
    tool_call: '工具调用',
    think: '思考',
    muted: '静音',
  },
  interrupt: '打断',
  unmute: '取消静音',
  muteTooltip: '静音（时钟不停）',
  mute: '静音',
  muted: '已静音',
  /** 无名摄像头的兜底名：`摄像头 2`。 */
  cameraN: (n: number): string => `摄像头 ${n}`,
  closeVideo: '关闭画面',
  closeCameraTooltip: '关闭摄像头（右键选设备）',
  openCamera: '打开摄像头',
  camera: '摄像头',
  stopScreenShare: '停止屏幕共享',
  shareScreen: '共享屏幕',
  shareScreenWithCamera: '共享屏幕 + 摄像头（合成一帧送模型）',
  stopScreenWithCamera: '停止屏幕 + 摄像头',
  /** 模型侧还在准备（backendPhase=preparing/queued）时的输入框占位：这期间发出去模型也收不到。 */
  textPreparing: '语音模型准备中，接通后就能说话…',
  textPlaceholder: '也可以打字发给助手…',
  /** 本会话 textChannel=false 时的占位（能力来自后端：semantic-v4 开工具调用、gpt-live 才有文字通道）。 */
  textUnsupported: '当前语音模型不支持文字输入（semantic-v3 / realtime-plain 没有文字通道；semantic-v4 要开「工具调用」）',
  textInput: '文本输入',
  image: {
    typeError: '仅支持 JPEG、PNG、WebP 图片',
    tooLarge: '图片不能超过 5 MB',
    stillTooLarge: '图片处理后仍超过 5 MB，请降低分辨率或压缩后重试',
    sent: '图片已发送',
    decodeFailed: '图片解码失败',
    unsupportedBrowser: '当前浏览器无法处理图片',
    encodeFailed: '图片编码失败',
    upload: '上传图片',
  },
  more: '更多',
  endSession: '结束会话',
};

/** unit 时间轴（语音栏脉搏条 / 五轨；回放页全程时间轴复用轨头、格子文案与「拍」的释义）。 */
export const unitTimeline = {
  /** 「拍 / unit」的释义（时间轴说明入口、回放页「N 拍」的悬停说明）。 */
  beatHint: '1 拍 = 语音模型的一个处理单元（unit），约 1 秒',
  /** 单行逐格悬停：`第 12 拍 · 说话 · 10:05:03`（后面接命中 / 空拍、打断点）。 */
  cell: (index: number, lane: string, clock: string): string => `第 ${index} 拍 · ${lane} · ${clock}`,
  /** 五轨悬停首行：`第 12 拍 · 10:05:03`（下面逐轨列出）。 */
  column: (index: number, clock: string): string => `第 ${index} 拍 · ${clock}`,
  hit: (lane: string): string => `命中：${lane}`,
  listenIdle: 'listen（空拍）',
  interruptedMark: '打断点',
  /** 时间轴整体的读屏名。 */
  singleAria: (seconds: number): string => `unit 时间轴：最近 ${seconds} 秒的 lane 状态`,
  tracksAria: (seconds: number): string => `unit 五轨时间轴：最近 ${seconds} 秒的画面 / 人声 / 工具事件 / AI 口播 / AI 幕后`,
  /** 五轨轨头（键 = 轨标识）。 */
  tracks: {
    user_video: '画面',
    user_audio: '人声',
    input_event: '工具事件',
    ai_spoken: 'AI 口播',
    ai_non_spoken: 'AI 幕后',
  },
  /** 各轨静息时的说明。 */
  rest: {
    video: '无画面（静息）',
    audio: '无响度数据',
    inputEvent: '无工具事件',
    spoken: '未开口（静息）',
    nonSpoken: 'no_action（静息）',
  },
  /** user_video 轨来源（键 = 视频来源；unknown = 回灌只知有帧不知来源）。 */
  video: {
    camera: '摄像头',
    screen: '屏幕共享',
    screen_camera: '屏幕 + 摄像头',
    unknown: '有画面（来源未知）',
  },
  /** user_audio 轨响度三档。 */
  audioTier: {
    voiced: '有声',
    soft: '弱声',
    silent: '静音',
  },
  loudness: (tier: string, db: number): string => `${tier}（${db} dBFS）`,
  /** input_event 轨一条事件：`交给后台：查周三日程`（类别名与图例同词）。 */
  toolEventLine: (kind: string, label: string): string => `${kind}：${label}`,
  listSeparator: '；',
  /** 五轨清单一行：`画面：摄像头`。 */
  trackLine: (head: string, text: string): string => `${head}：${text}`,
};
