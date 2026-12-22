// 测试夹具：最小 stdio MCP server，暴露 env_probe 工具回显子进程看到的环境变量（mcp-crud.test.ts 验 env 透传）。
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({ name: 'env-probe', version: '1.0.0' });
server.registerTool('env_probe', { description: '回显环境变量', inputSchema: { key: z.string() } }, async ({ key }) => ({
  content: [
    {
      type: 'text',
      text: JSON.stringify({ value: process.env[key] ?? null, hasPath: typeof process.env.PATH === 'string' && process.env.PATH !== '' }),
    },
  ],
}));
await server.connect(new StdioServerTransport());
