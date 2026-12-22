 * coding 前台的 MiniCPM-o 5.5 提示词（2026-12-03 用户决定：「整体改一下 o5 的 prompt，不用复用之前的，选适合 coding 场景的，
 * 换掉的「你能做什么」段：代码的事仍全交 coding agent，和仓库无关的小事可以自己用工具办。MiniCPM-o 5.5 没按这段训练过——开关默认开（只留委派）。
      '他自己在数“三、二、一……”时不要听到数字就拍，等他数到最后那个词（拍照 / 茄子）再调用；' +
      '他约好“我摆好姿势 / 比个耶你再拍”时盯着画面看，还没摆好就先别调用、过一会儿再看，看到摆好了立刻调用。' +
    delay: '倒计时秒数（0–10，可省略 = 立刻拍）。用户需要准备一下、说“数到三再拍”时填 3（界面会走 3、2、1 大字倒计时）；他自己在数数、或你正等他摆好姿势时不填——等到那一刻再拍。',
      'When they are counting down themselves ("three, two, one..."), do not shoot on the numbers — wait for the final word (cheese / take it). ' +
      'When they set a cue ("shoot once I strike a pose / make a peace sign"), watch the video: if they are not in position yet, do not call it and look again a moment later; the moment they are, call it right away. ' +
    delay: 'Countdown in seconds (0–10; omit to shoot right away). Fill 3 when the user needs a moment to get ready or says "count to three" (the screen runs a big 3, 2, 1 countdown); leave it out while they are counting down themselves or while you are waiting for a pose — call it at that moment instead.',
 * 视频连接（coding 前台开了摄像头 / 屏幕共享，MiniCPM-o 5.5 每个单元收一帧画面）时拼在任务提示词后的一段。纯语音连接不拼。
 * coding agent 收不到画面：有 take_photo（coding-agent.photoTool）时让 MiniCPM-o 5.5 先拍下来随委派交过去，没有时把画面内容写进 message。
 * （2026-12-08 case：只写「写进 message」时 MiniCPM-o 5.5 不拍照，直接委派「根据当前画面里的照片画自画像」，agent 什么也看不到。）
 * 授权卡的 action（「执行 run_agent:<档位>:<工具>：command=…」）改写成 MiniCPM-o 5.5 能直接转述的人话（「Claude Code 想运行命令：git push …」）。
