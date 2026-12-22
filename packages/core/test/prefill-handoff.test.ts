import { UNIT_PCM16_BYTES, type InteractionServerMessage } from '@cpmo/protocol';
  it('prewarms and hands off with the standalone master switch off', async () => {
    expect(h.ctx.o5.textChannelSupported).toBe(false);
    h.trigger();
    await until(() => h.frames[1]?.some((f) => f.type === 'session.init') === true);
    h.ready(1);
    await until(() => h.ctx.o5.sessionGeneration === 2);
    expect(h.frames[1]!.find((f) => f.type === 'input.standalone_event').event_id).toMatch(/^memory_/);
    await until(() => h.frames[1]!.some((f) => f.type === 'input.standalone_event' && f.content.includes('北京晴天')));
  it('single-shot rotation still backfills a call opened during its drain to A', async () => {
    const h = await harness();
    h.ctx.configCenter.set('interaction', 'sessionPrefillEnabled', false);
    h.trigger();
    h.send(0, { type: 'response.tool_call.done', tool_call_id: 'tc_1', call: { name: 'delegate_task', arguments: { message: '查询天气' } } });
    await until(() => h.messages.some((m) => m.type === 'delegation.update' && m.status === 'running'));
    expect(h.messages.filter((m) => m.type === 'session.state').at(-1)).toMatchObject({ switching: true });
    h.finishTask();
    await until(() => h.frames[0]!.some((f) => f.type === 'input.tool_result' && JSON.stringify(f).includes('北京晴天')));
  });
