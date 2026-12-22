  it('三个第三方 provider 都在协议词表、配置 enum 与已保存端点词表里；缺省仍是 MiniCPM-o 5.5 自家协议（semantic-v5）', () => {
    // 缺省协议不是第三方 provider：切第三方要用户显式选（providerModel / providerVoice 留空 = 各家默认）
    expect(o5ConfigSpec.defaults.dialect).toBe('semantic-v5');
    expect(THIRD_PARTY_REALTIME_DIALECTS).not.toContain(o5ConfigSpec.defaults.dialect);
