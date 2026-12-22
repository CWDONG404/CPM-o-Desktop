/**
 * 本机模型下载的失败大类（机器码）：转写 / Embedding / 声纹三套模型共用同一个下载器
 * （core plugins/asr/local-download.ts），失败原因也共用这一张表。
 *
 * 为什么要机器码：下载器给出的 `error` 是面向排查的中文原文（带源主机名、字节数、底层错误码），
 * 直接丢给用户既看不懂、又在非中文界面里是错的语种。界面按 kind 渲染本地化的「这是什么、该怎么办」，
 * 原文作为细节另行展示。**新增取值必须同时补齐 admin-web 六语文案**（i18n/messages/<locale>/settings.ts）。
 *
 * 分类口径（见 local-download.ts classify*）：
 * - unreachable 连不上：DNS 查不到 / 拒绝连接 / 连接被重置 / 超时 / 下到一半断流（被墙通常落在这一类）；
 * - tls         证书或代理拦截：TLS 校验失败——公司网络、杀毒软件或 VPN 做了中间人；
 * - blocked     源拒绝了这次下载（401 / 403 / 451）：常见于代理把出口换到境外后被源站按地区限制；
 * - notFound    源上没有这个文件（404 / 410）：上游删档或改了路径；
 * - server      源暂时不可用（5xx / 429 / 408）：等一会儿重试通常能好；
 * - disk        磁盘空间不足或写盘失败；
 * - manifest    体积 / SHA256 与应用内清单不符，且**每个源都这样**：上游换了文件或清单登记错了，
 *               用户重试多少次都没用，只能升级应用或等修（2026-12-18 声纹模型即此类）；
 * - other       以上都不是。
 */
export const MODEL_DOWNLOAD_FAILURE_KINDS = ['unreachable', 'tls', 'blocked', 'notFound', 'server', 'disk', 'manifest', 'other'] as const;

export type ModelDownloadFailureKind = (typeof MODEL_DOWNLOAD_FAILURE_KINDS)[number];
