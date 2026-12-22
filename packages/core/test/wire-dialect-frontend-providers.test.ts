  it('三个第三方 provider 都在协议词表、配置 enum 与已保存端点词表里；缺省仍是 MiniCPM-o 5.5 自家协议（semantic-v5）', () => {
    // 缺省协议不是第三方 provider：切第三方要用户显式选（providerModel / providerVoice 留空 = 各家默认）
    expect(o5ConfigSpec.defaults.dialect).toBe('semantic-v5');
    expect(THIRD_PARTY_REALTIME_DIALECTS).not.toContain(o5ConfigSpec.defaults.dialect);
  it('能力：前台模型自己调工具；没有 unit 级 force_listen / ACK / 网关排队 / MiniCPM-o 5.5 配方；会话建立前不推流', () => {
  it('连接 URL：qwen 补 ?model=（地址已写则不覆盖）；gemini 原样；MiniCPM-o 5.5 不受影响', () => {
  it('鉴权：MiniCPM-o 5.5 口径不变（Bearer，O5_BACKEND_TOKEN 兜底）；gemini 用 x-goog-api-key；第三方再回退各家环境变量', () => {
