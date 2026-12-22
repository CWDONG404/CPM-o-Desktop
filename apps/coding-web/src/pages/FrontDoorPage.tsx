import { voiceStateText } from '../components/coding/voiceOrbText';
            {/* 连接中：有细分（排队 / 模型准备中 / 上下文处理中）就如实说，不再一律「正在连接…」 */}
            <div className="cpm-voice-state" data-state={orb.state} data-phase={orb.connecting?.phase} role="status" aria-live="polite">
              {voiceStateText(orb.state, orb.connecting, m)}
        <aside
          className="cpm-coding-aside"
          style={{
            width: resize.size,
            // 从窗口顶边铺满（盖过 titlebar 让出区），内容仍从让出区下沿开始——与左侧栏齐平，不留顶部空条
            marginTop: 'calc(var(--cpm-titlebar-inset, 0px) * -1)',
            paddingTop: 'var(--cpm-titlebar-inset, 0px)',
            boxSizing: 'border-box',
          }}
        >
