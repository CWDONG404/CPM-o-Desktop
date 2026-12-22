 *   asr = 本页一条 CuaAudioLink（/ws/cua）；o5 = 本页交互会话（startSession surface='cua'，不静音、开工具调用、带视频，
 *   走 MiniCPM-o 5.5 控制 / Freefall：MiniCPM-o 5.5 实时听 + 看屏幕，直接调 act / find / check / say / draw 工具；工具由 core 本地执行）；
  cuaMissingPermissions,
  requestCuaPermissions,
        if (blocker !== undefined && cuaMissingPermissions(status).length > 0) {
          // 缺关键权限（辅助功能 / 屏幕录制）：先弹系统授权框，再查一次状态
          try {
            await requestCuaPermissions();
            const after = await fetchCuaStatus();
            nextRoute = after.route;
            blocker = cuaStartBlocker(after);
          } catch {
            // 请求失败就沿用原来的拦截原因
          }
        }
        blocker = cause instanceof Error && cause.message !== '' ? cause.message : '查不到「指令操作」的状态，确认应用已启动后重试';
        // o5 路线（Freefall：O5 实时听 + 看屏幕直接控制）：这个模式没有口播，不静音（要听指令）、
        // 工具调用必须开（act / find / check / say / draw 由 core 插件在本地执行）、必须开视频（让 O5 看到屏幕）
        await startSession({ surface: 'cua', muteOnConnect: false, fc: true, video: true });
