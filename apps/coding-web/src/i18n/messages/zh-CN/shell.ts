/**
 * 「shell」面文案（zh-CN 基准）：应用外壳侧栏（layout/AppShell）、新版本提示（UpdateNotice）、加载态（LoadState）、
 * 会话列表格式化（api/sessions）、语音链路判定措辞（store/voiceLink）、通道展示名（store/sessionPrefs.describeChannels）、
 * 链路状态条（workspace/LinkStatusBar）。键名按 组件.用途 命名，带参数写函数；其它语言文件结构必须与之一致。
 */
export const shell = {
  /** 会话命名 / 时间格式化（api/sessions；侧栏、开始页、对话页共用）。 */
  session: {
    /** 无标题会话的兜底名：当天 `14:05 的会话`；非当天 `10-15 14:05 的会话`；不在今年 `2025-12-31 14:05 的会话`（when 由 api/sessions 拼好）。 */
    sessionAt: (when: string): string => `${when} 的会话`,
    /** 进行中的会话：`14:05 起的会话`。 */
    sessionSince: (clock: string): string => `${clock} 起的会话`,
  },
  /** 语音模型链路判定措辞（store/voiceLink，纯函数同步取）。 */
  voiceLink: {
    /** 端点描述里的协议后缀：`（协议 semantic-v3）`。 */
    dialect: (dialect: string): string => `（协议 ${dialect}）`,
    label: {
      loading: '链路状态未知',
      unconfigured: '语音模型未配置',
      /**
       * 服务端拒绝开会话、并指明了出错的配置项（session.state.errorField）：端点填了，但某一项用不了。
       * 服务端原文以这句加「：」开头（状态条描述据此去掉重复前缀）。
       */
      misconfigured: '语音模型配置有误',
      /** 同上，出错项是 init 参考音频（TTS Prompt 音频 / System 参考音频：本机 WAV 读不出来、路径口径不对等）。 */
      refAudioUnavailable: '参考音频不可用',
      ready: '语音模型已配置',
      connecting: '正在连接语音模型…',
      /**
       * WS 已连上、网关排队中：`排队中（第 2 位，共 5 人，预计约 1 分钟）`。position=第几位、length=队列里一共几个会话、
       * wait=预计等待（已按 voiceLink.queue 换算好的说法）——网关给了哪项写哪项，一项都没有 → `排队中…`。
       */
      queued: ({ position, length, wait }: { position?: number; length?: number; wait?: string }): string => {
        const where =
          position !== undefined ? `第 ${position} 位${length !== undefined ? `，共 ${length} 人` : ''}` : length !== undefined ? `共 ${length} 人` : undefined;
        const parts = [where, wait !== undefined ? `预计${wait}` : undefined].filter((part): part is string => part !== undefined);
        return parts.length > 0 ? `排队中（${parts.join('，')}）` : '排队中…';
      },
      /** 已分配 worker、等语音模型建好会话（init 处理中，实测 4–25 秒）。 */
      switching: '上下文长度已满，正在处理，输入已暂停…',
      preparing: '模型准备中…',
      /**
       * 冷启动追帧（session.state.catchUp）：会话已建好，模型还在消化等建会话期间积压的音频——仍算准备中。
       * seconds = 服务端按追帧速度估的剩余秒数（估得出才有）；units = 还没送进模型的音频秒数（1 拍 = 1 秒）。
       */
      preparingCatchUp: ({ units, seconds }: { units: number; seconds?: number }): string =>
        seconds !== undefined ? `模型准备中…（还要约 ${seconds} 秒）` : `模型准备中…（还有 ${units} 秒音频待处理）`,
      connected: '语音模型已连接',
      /** 追帧保底到点仍没追上（catchUp.lagging）：照常可用，但后端比实时慢，回应会延迟；units = 比实时晚的秒数。 */
      connectedLagging: (units: number): string => `语音模型已连接（比实时慢约 ${units} 秒，回应会延迟）`,
      failed: '连不上语音模型',
      failedBusy: '语音模型通道被占用',
      failedClosed: '与语音模型的连接已断开',
      failedDisabled: '会话接入已停用',
      failedUnavailable: '语音会话服务未就绪',
    },
    tag: {
      connected: '已连接',
      unconfigured: '未配置',
      /** 未配置档里服务端指明了出错配置项（label.misconfigured / refAudioUnavailable 的短词）。 */
      misconfigured: '配置有误',
      failed: '连接失败',
      connecting: '连接中',
      queued: (position?: number): string => (position !== undefined ? `排队中 · 第 ${position} 位` : '排队中'),
      switching: '处理中',
      preparing: '准备中',
    },
    /** 排队的预计等待（label.queued 的 wait）：不到 1 分钟按秒（向上取整），1 分钟起按分钟（四舍五入）。 */
    queue: {
      waitSeconds: (n: number): string => `约 ${n} 秒`,
      waitMinutes: (n: number): string => `约 ${n} 分钟`,
    },
  },
  /** 通道展示名（sessionPrefs.describeChannels：`文本+语音+视频 · 工具调用`）。 */
  channels: {
    text: '文本',
    voice: '语音',
    video: '视频',
    toolCalls: '工具调用',
  },
};
