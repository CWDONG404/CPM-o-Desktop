/**
 * health/precheck 回归：prompt-freshness 会枚举后台工具，工具 availability 不能因为
 * 可选的八中心服务缺席而触发 Cordis 的「property ... is not registered」告警。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startServer, type StartedServer } from '../src/index';

const servers: StartedServer[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('GET /health/precheck', () => {
  it('反复检查提示词新鲜度时不记录可选中心的未注册属性告警', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-health-precheck-'));
    tempDirs.push(root);
    const configFile = path.join(root, 'config.json');
    fs.writeFileSync(configFile, '{}');

    const server = await startServer({
      port: 0,
      host: '127.0.0.1',
      guard: false,
      appOptions: {
        dbPath: path.join(root, 'harness.db'),
        workspacesRoot: path.join(root, 'workspaces'),
        configFile,
      },
    });
    servers.push(server);

    // Cordis 经 internal/warning 事件报「property X is not registered」（不走 logger.warn），在这里听
    const warnings: string[] = [];
    server.ctx.on('internal/warning', (error: Error) => {
      warnings.push(error.message);
    });

    for (let i = 0; i < 3; i += 1) {
      const response = await fetch(`http://127.0.0.1:${server.admin.port}/api/v1/health/precheck`);
      expect(response.status).toBe(200);
    }

    expect(warnings.filter((warning) => /property (search|todo|cron|notes) is not registered/.test(warning))).toEqual([]);
  });
});
