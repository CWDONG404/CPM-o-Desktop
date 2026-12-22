import { UNIT_PCM16_BYTES, type ForegroundMemoryChanges, type InteractionServerMessage, type RotationHost, type SessionInitEvent } from '@cpmo/protocol';
  // 本套件测的是「单轮 init 换代」（rotateModelSession）：显式钉住走这条路的方言——semantic-v4 / v5 会被
  // interaction.sessionPrefillEnabled 接管成两阶段预热交接（prefillEnabled() 只认 base64 semantic 方言），
  // 那条路由 prefill-handoff.test.ts（钉 semantic-v4）覆盖。缺省方言已改为 semantic-v5，这里不能再吃缺省。
  ctx.configCenter.set('o5-adapter', 'dialect', options.plain ? 'realtime-plain' : 'semantic-v3');
  it('holds the automatic switch while foreground memory is disabled and keeps the old connection alive', async () => {
    const live = await setup();
    live.ctx.configCenter.set('foreground-memory', 'enabled', false);
    live.text('停用期间的原文');
    const flush = vi.spyOn(live.ctx.foregroundMemory, 'flushForHandoff');
    live.commit(20000);
    live.commit(20000);
    await tick();
    expect(flush).not.toHaveBeenCalled();
    expect(live.connections()).toBe(1);
    expect(live.states().at(-1)).toMatchObject({ active: true });
    expect(live.states().some((s) => s.switching || s.error)).toBe(false);
    live.ctx.configCenter.set('foreground-memory', 'enabled', true);
    live.commit(20000);
    await until(() => live.connections() === 2);
  });

  it('holds the automatic switch while background compression keeps failing, then switches once it recovers', async () => {
    let failing = true;
    const live = await setup({ memory: { compressor: { compress: async (input) => {
      if (failing) throw new Error('compression_http_401');
      return compactReply(input, '恢复后的摘要');
    } } } });
    live.text('压缩失败期间的原文');
    live.ctx.sqlite.db.prepare('UPDATE foreground_memory SET next_compact_at = 1 WHERE session_id = ?').run(live.id);
    await live.ctx.foregroundMemory.tick();
    expect(live.ctx.foregroundMemory.get(live.id, 'test-domain')?.failures).toBe(1);
    const flush = vi.spyOn(live.ctx.foregroundMemory, 'flushForHandoff');
    live.commit(20000);
    await tick();
    expect(flush).not.toHaveBeenCalled();
    expect(live.connections()).toBe(1);
    expect(live.states().some((s) => s.switching || s.error)).toBe(false);
    failing = false;
    live.ctx.sqlite.db.prepare('UPDATE foreground_memory SET retry_at = 0 WHERE session_id = ?').run(live.id);
    await live.ctx.foregroundMemory.tick();
    expect(live.ctx.foregroundMemory.get(live.id, 'test-domain')?.failures).toBe(0);
    live.commit(20000);
    await until(() => live.connections() === 2);
    expect(live.initText(1)).toContain('恢复后的摘要');
  });

    // 壳文本段按现配置；参考音频在会话开始时定下（o5-adapter.pinSessionAudio），中途改 systemRefAudioPath 不进新一代
    expect(live.inits[1]!.system.segments.map((s) => s.kind)).toEqual(['text', 'text']);
    const segment = live.inits[1]!.system.segments[1]!;
  it('新一代 init 组装不出来（InitAudioError，参考音频读不出来）：立即终止换代、报可读原因 + errorField，不退避重试、不再加代次', async () => {
    const live = await setup();
    vi.mocked(live.ctx.o5.buildInit).mockImplementation(() => {
      throw new o5.InitAudioError('TTS Prompt 音频（o5-adapter.ttsPromptAudioPath）找不到本机文件 /gone/ref.wav：请确认路径', 'o5-adapter.ttsPromptAudioPath');
    });
    const startedAt = Date.now();
    live.commit(20000);
    await until(() => live.states().some((s) => s.errorKind === 'unconfigured'));
    expect(Date.now() - startedAt).toBeLessThan(1_500); // 不按 2s / 4s… 退避重试到 10 分钟切换超时
    const failed = live.states().at(-1)!;
    expect(failed).toMatchObject({ active: false, switching: false, errorKind: 'unconfigured', errorField: 'o5-adapter.ttsPromptAudioPath', sessionId: live.id });
    expect(failed.error).toBe('会话切换失败：语音模型配置有误：TTS Prompt 音频（o5-adapter.ttsPromptAudioPath）找不到本机文件 /gone/ref.wav：请确认路径。改好后重新开始会话。');
    await new Promise((resolve) => setTimeout(resolve, 2_300)); // 过了首个退避间隔（2s）也没有再试
    expect(vi.mocked(live.ctx.o5.buildInit)).toHaveBeenCalledTimes(2); // 首代 + 这一次
    expect(live.connections()).toBe(1); // 没去连新一代
    expect(live.ctx.o5.sessionGeneration).toBe(2);
    expect(live.states().filter((s) => s.error !== undefined)).toHaveLength(1);
  });

