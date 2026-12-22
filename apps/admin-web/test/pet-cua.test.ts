 * - 可用性：parseCuaStatus 宽松解析；cuaStartBlocker 按插件开关 / 指令模式模型 / asr 本机模型 / 辅助功能权限 / 辅助进程挡开始，
  cuaSocketUrl,
  currentCuaLocale,
import { useLocaleStore } from '../src/i18n/locale';
    expect(cuaStartBlocker({ ...READY, llmConfigured: false, reason: '指令模式模型未配置 API Key' })).toBe('指令模式模型未配置 API Key');
      { step: 2, label: '点击', status: 'failed', message: '找不到按钮' },
    expect(cuaCaption(view)).toBe('✗ 点击没做成：找不到按钮');
  it('o5 live：同一会话级 commandId 下多步累积、say 显示、done 后收尾', () => {
    const cid = 'live-session-1';
    let view = run([
      ev('action', { commandId: cid, route: 'o5', step: 1, action: 'click', status: 'running', label: '点击 「微信」' }),
      ev('action', { commandId: cid, step: 1, status: 'done', label: '点击 「微信」' }),
      ev('action', { commandId: cid, step: 2, action: 'type', status: 'running', label: '输入「你好」' }),
    ]);
    expect(view.commandId).toBe(cid);
    expect(view.steps).toEqual([
      { step: 1, label: '点击', status: 'done' },
      { step: 2, label: '输入文字', status: 'running' },
    ]);
    expect(cuaPetStatus('listening', view)).toEqual({ status: 'tool', label: '执行中' });
    expect(cuaViewSettled(view)).toBe(false);

    // 同一步结束帧不带 action 时沿用已有类别；失败带原因；say 正常显示
    view = run(
      [
        ev('action', { commandId: cid, step: 2, status: 'failed', message: '找不到输入框' }),
        ev('say', { commandId: cid, route: 'o5', text: '没找到输入框，先点开聊天窗口' }),
      ],
      view,
    );
    expect(view.steps).toEqual([
      { step: 1, label: '点击', status: 'done' },
      { step: 2, label: '输入文字', status: 'failed', message: '找不到输入框' },
    ]);
    expect(view.say).toBe('没找到输入框，先点开聊天窗口');
    expect(cuaCaption(view)).toBe('没找到输入框，先点开聊天窗口');
    // 还没 done：不进入收起计时
    expect(cuaViewSettled(view)).toBe(false);

    // 会话关闭时收到一次 done：收尾（还在跑的步骤记跳过）+ settled
    const running = run([ev('action', { commandId: cid, step: 3, action: 'scroll', status: 'running' })], view);
    expect(cuaViewSettled(running)).toBe(false);
    const finished = reduceCuaEvent(running, ev('done', { commandId: cid, route: 'o5', ok: true }));
    expect(finished.steps.map((step) => step.status)).toEqual(['done', 'failed', 'skipped']);
    expect(finished.done).toEqual({ ok: true });
    expect(cuaViewSettled(finished)).toBe(true);
  });

// ─── WS 地址 locale ───────────────────────────────────────────

describe('/ws/cua 地址带界面语言', () => {
  it('cuaSocketUrl：有 locale 带查询参数、https 走 wss、空 locale 不带', () => {
    expect(cuaSocketUrl({ protocol: 'http:', host: '127.0.0.1:46173' }, 'zh-CN')).toBe('ws://127.0.0.1:46173/ws/cua?locale=zh-CN');
    expect(cuaSocketUrl({ protocol: 'https:', host: 'cpm.example' }, 'en')).toBe('wss://cpm.example/ws/cua?locale=en');
    expect(cuaSocketUrl({ protocol: 'http:', host: '127.0.0.1:46173' }, '')).toBe('ws://127.0.0.1:46173/ws/cua');
  });

  it('缺省取 i18n 当前界面语言；CuaAudioLink 的缺省 socket 也走这个地址', async () => {
    const previous = useLocaleStore.getState().preference;
    const urls: string[] = [];
    class CaptureSocket implements CuaSocket {
      binaryType = '';
      readyState = 0;
      bufferedAmount = 0;
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onclose: ((event: CloseEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      constructor(url: string) {
        urls.push(url);
      }
      send(): void {}
      close(): void {
        this.readyState = 3;
      }
    }
    const originalWebSocket = globalThis.WebSocket;
    try {
      useLocaleStore.getState().setPreference('zh-CN');
      expect(currentCuaLocale()).toBe('zh-CN');
      expect(cuaSocketUrl()).toBe('ws://127.0.0.1:46173/ws/cua?locale=zh-CN');
      vi.stubGlobal('WebSocket', CaptureSocket);
      const link = new CuaAudioLink({
        onEvent: () => undefined,
        onPhase: () => undefined,
        openMic: async () => new FakeMic(() => undefined),
      });
      link.start();
      await flush();
      link.stop();
      expect(urls).toEqual(['ws://127.0.0.1:46173/ws/cua?locale=zh-CN']);
    } finally {
      vi.stubGlobal('WebSocket', originalWebSocket);
      useLocaleStore.getState().setPreference(previous);
    }
  });
});

