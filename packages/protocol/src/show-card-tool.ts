import type { ToolDefinition } from './o5-events';

/**
 * show_card 六型卡片分支（text / feedback / list / score / weather / map）：两个定义共用，分支顺序即训练口径。
 */
const SHOW_CARD_BRANCHES = [
  {
    type: 'object',
    description: '文本卡片：结论、建议、注意事项、计划、步骤、Tips 等文字内容。',
    properties: {
      type: { type: 'string', const: 'text' },
      title: { type: 'string', description: '标题。' },
      lines: {
        type: 'array',
        items: { type: 'string' },
        description: '正文行列表，每个元素为一行文本，至少一行；只有一段内容时使用只含一个元素的数组。',
      },
      emoji: { type: ['string', 'null'], description: '标题前的单个 emoji；没有则填 null。' },
      tone: {
        type: ['string', 'null'],
        enum: ['neutral', 'info', 'success', 'warning', 'danger', 'brand', null],
        description: '卡片色调，由客户端适配主题，禁止直接写颜色值；没有则填 null。',
      },
    },
    required: ['type', 'title', 'lines', 'emoji', 'tone'],
    additionalProperties: false,
  },
  {
    type: 'object',
    description:
      '轻量反馈卡片：一个视觉元素配一句说明。emoji 与 animation 必须恰好一个非 null：情绪反馈在 emoji 放单个 emoji 字符、animation 填 null；等待/加载/思考等过程提示在 animation 填动画名、emoji 填 null。',
    properties: {
      type: { type: 'string', const: 'feedback' },
      caption: { type: 'string', description: '说明文字。' },
      emoji: { type: ['string', 'null'], description: '单个 emoji 字符；使用 animation 时填 null。' },
      animation: {
        type: ['string', 'null'],
        enum: ['pulse', 'wave', 'spinner', 'success', 'thinking', null],
        description: '内置动画名称，用于过程性动效；使用 emoji 时填 null。',
      },
    },
    required: ['type', 'caption', 'emoji', 'animation'],
    additionalProperties: false,
  },
  {
    type: 'object',
    description:
      '列表卡片：标题加若干结构化行。普通列表用 title/subtitle/trailing；key-value 指标把指标名放 row.title、指标值放 row.trailing（右对齐）；选择题把题干放 title、选项放 rows，推荐项置 selected=true，选项说明放 subtitle。',
    properties: {
      type: { type: 'string', const: 'list' },
      title: { type: 'string', description: '列表标题；选择题中即题干。' },
      rows: {
        type: 'array',
        description: '行列表，至少一行。',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string', description: '行主标题。' },
            subtitle: { type: ['string', 'null'], description: '行副文本；没有则填 null。' },
            trailing: {
              type: ['string', 'null'],
              description: '行右侧附加信息，右对齐展示，可用于放指标值；没有则填 null。',
            },
            selected: {
              type: ['boolean', 'null'],
              description: '是否为推荐/选中项，仅选择题场景使用；否则填 null。',
            },
          },
          required: ['title', 'subtitle', 'trailing', 'selected'],
          additionalProperties: false,
        },
      },
    },
    required: ['type', 'title', 'rows'],
    additionalProperties: false,
  },
  {
    type: 'object',
    description: '比分卡片：体育赛事对阵双方与比分，固定双侧版式。',
    properties: {
      type: { type: 'string', const: 'score' },
      title: { type: 'string', description: '赛事名称。' },
      status: { type: 'string', description: '比赛状态，如"第78分钟"、"比赛结束"。' },
      home: {
        type: 'object',
        description: '主队。',
        properties: {
          name: { type: 'string', description: '队伍名称。' },
          score: { type: 'number', description: '比分。' },
        },
        required: ['name', 'score'],
        additionalProperties: false,
      },
      away: {
        type: 'object',
        description: '客队。',
        properties: {
          name: { type: 'string', description: '队伍名称。' },
          score: { type: 'number', description: '比分。' },
        },
        required: ['name', 'score'],
        additionalProperties: false,
      },
      note: { type: ['string', 'null'], description: '补充说明；没有则填 null。' },
    },
    required: ['type', 'title', 'status', 'home', 'away', 'note'],
    additionalProperties: false,
  },
  {
    type: 'object',
    description: '天气卡片：单个城市的天气信息，带动效。',
    properties: {
      type: { type: 'string', const: 'weather' },
      city: { type: 'string', description: '城市名。' },
      condition: {
        type: 'string',
        description: '天气状况 code。',
        enum: ['sunny', 'clear', 'cloudy', 'overcast', 'rain', 'showers', 'thunder', 'snow', 'fog', 'wind'],
      },
      desc: { type: 'string', description: '天气中文描述，如"小雨转多云"。' },
      temp: { type: 'integer', description: '当前温度。' },
      unit: { type: 'string', description: '温度单位，如"℃"。' },
      humidity: { type: ['string', 'null'], description: '湿度，如"72%"；没有则填 null。' },
      wind: { type: ['string', 'null'], description: '风力，如"东北风3级"；没有则填 null。' },
      high: { type: ['integer', 'null'], description: '最高温；没有则填 null。' },
      low: { type: ['integer', 'null'], description: '最低温；没有则填 null。' },
    },
    required: ['type', 'city', 'condition', 'desc', 'temp', 'unit', 'humidity', 'wind', 'high', 'low'],
    additionalProperties: false,
  },
  {
    type: 'object',
    description:
      '地图卡片：地点标记和路线。markers/routes 数据必须来自 map_search 工具返回的 card 字段，原样透传，不要自行编造坐标。客户端支持拖动、缩放和选择地点。',
    properties: {
      type: { type: 'string', const: 'map' },
      title: { type: 'string', description: '地图标题。' },
      provider: { type: 'string', description: '地图提供商。', enum: ['amap', 'osm'] },
      markers: {
        type: 'array',
        description: '地点标记列表，至少一个。',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '地点 ID（POI ID，或 "origin" / "destination"）。' },
            name: { type: 'string', description: '地点名称。' },
            address: { type: ['string', 'null'], description: '地址；没有则填 null。' },
            latitude: { type: 'number', description: '纬度。' },
            longitude: { type: 'number', description: '经度。' },
            distanceMeters: { type: ['number', 'null'], description: '距用户距离（米）；没有则填 null。' },
          },
          required: ['id', 'name', 'address', 'latitude', 'longitude', 'distanceMeters'],
          additionalProperties: false,
        },
      },
      routes: {
        type: ['array', 'null'],
        description: '路线列表，路线规划时填写；仅地点搜索时填 null。',
        items: {
          type: 'object',
          properties: {
            mode: {
              type: 'string',
              description: '出行方式。',
              enum: ['driving', 'walking', 'transit', 'cycling'],
            },
            distanceMeters: { type: 'number', description: '路线总距离（米）。' },
            durationSeconds: { type: 'number', description: '预计耗时（秒）。' },
            path: {
              type: 'array',
              description: '路径点列表，至少一个点。',
              items: {
                type: 'object',
                properties: {
                  latitude: { type: 'number', description: '纬度。' },
                  longitude: { type: 'number', description: '经度。' },
                },
                required: ['latitude', 'longitude'],
                additionalProperties: false,
              },
            },
          },
          required: ['mode', 'distanceMeters', 'durationSeconds', 'path'],
          additionalProperties: false,
        },
      },
      note: { type: ['string', 'null'], description: '地图底部附加说明；没有则填 null。' },
    },
    required: ['type', 'title', 'provider', 'markers', 'routes', 'note'],
    additionalProperties: false,
  },
] as const;

/** show_card 的工具描述（训练侧提示词基线2026-10-16 中文 tool_description 原文）。 */
export const SHOW_CARD_DESCRIPTION =
  '在对话中渲染一个结构化展示卡片，用于呈现文本结论、情绪/过程反馈、列表指标、选项、比分、天气、地图等结构化结果。一次回答最多一个卡片；不要在 JSON 里写颜色，只能用 tone 字段，客户端自动适配主题；渲染卡片后简洁口述核心结论，必要时补充说明或追问。card.type 仅支持 text / feedback / list / score / weather / map 六种。';

/**
 * Model-facing show_card v2 definition（默认）：只有 card 一个入参，与训练侧 2026-10-15 / 10-16 tool_description 逐字一致
 * （10-15 起去掉了 tool_call_id 的相关描述）。
 */
export const SHOW_CARD_TOOL_DEFINITION = {
  type: 'function',
  function: {
    name: 'show_card',
    description: SHOW_CARD_DESCRIPTION,
    strict: true,
    parameters: {
      type: 'object',
      properties: {
        card: {
          description: '六种卡片之一，按 type 字段区分，字段见各分支定义。',
          anyOf: SHOW_CARD_BRANCHES,
        },
      },
      required: ['card'],
      additionalProperties: false,
    },
  },
} as const satisfies ToolDefinition;

/**
 * 打开 o5-adapter.contentBlockEnabled（「show_card 承接内容卡片」，默认关）时下发的 show_card：多一个顶层 tool_call_id，
 * card 可填 null（null 分支排在六型之后，六型分支下标与默认定义一致）。要训练侧覆盖这个入参后再打开。
 */
export const SHOW_CARD_CONTENT_BLOCK_TOOL_DEFINITION = {
  type: 'function',
  function: {
    name: 'show_card',
    description:
      SHOW_CARD_DESCRIPTION +
      '另有一种用法：当工具结果里提示「已备好内容卡片」（后台备好的大段代码/文件改动/长文）且用户确实要看时，把提示里给出的 tool_call_id 填进 tool_call_id 参数、card 填 null，即可展示那张已备好的内容卡片；展示后只口述一句结论，不要念卡片正文。card 与 tool_call_id 恰好填一个、另一个填 null。',
    strict: true,
    parameters: {
      type: 'object',
      properties: {
        card: {
          description: '六种卡片之一，按 type 字段区分，字段见各分支定义；展示后台已备好的内容卡片时填 null。',
          anyOf: [...SHOW_CARD_BRANCHES, { type: 'null' }],
        },
        tool_call_id: {
          type: ['string', 'null'],
          description:
            '展示后台已备好的内容卡片时使用：填入该卡片所属 delegate_task 调用的 tool_call_id（来自工具结果里「已备好内容卡片」提示给出的值，不是本次 show_card 自己的调用 id），并把 card 填 null。展示自有六型卡片时此项填 null。',
        },
      },
      required: ['card', 'tool_call_id'],
      additionalProperties: false,
    },
  },
} as const satisfies ToolDefinition;
