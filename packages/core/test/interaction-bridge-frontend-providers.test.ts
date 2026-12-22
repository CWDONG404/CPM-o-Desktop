  ctx.configCenter.set('o5-adapter', 'systemSegments', ['<MiniCPM-o 5.5 训练壳>']);
  it('init：下发工具面与工具提示，不混入 MiniCPM-o 5.5 训练协议段 / 配方', async () => {
    expect(text).not.toContain('MiniCPM-o 5.5 训练壳');
