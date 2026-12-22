import type { ToolDefinition } from '@cpmo/protocol';
import { prepareSpawn, preparedSpawnOptions } from '../../services/platform-exec';
    // 解释器起不来（同步失败）：start 已转入降级
    if (this.failed || !this.child) return Promise.resolve(byteTokenCount(input));
    // Windows：PATHEXT 定位、.cmd 包装经 cmd.exe、不弹控制台窗口；spawn 同步抛（批处理参数不合法等）直接降级为字节估算
    try {
      const launch = prepareSpawn(this.python, ['-u', path.join(__dirname, 'token-counter.py')]);
      this.child = spawn(launch.command, launch.args, { stdio: 'pipe', ...preparedSpawnOptions(launch) });
    } catch {
      this.fail();
      return;
    }
